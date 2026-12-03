#!/usr/bin/env python3
# demo-seal: seals each finished UTC day of the demo's decision receipts, publishes the day files and the receipts
# files, anchors each day file in Bitcoin through OpenTimestamps and keeps every public receipt 168 hours at most.
# Design: DESIGN-RECEIPTS.md, sections 4, 6, 7 and 14. Python 3.12 (Ubuntu 24.04), standard library only; the
# opentimestamps library from the venv reads the .ots files when it is importable.
#
# On the server (/usr/local/sbin/demo-seal, run hourly by /etc/cron.d/demo-seal as the user demo-seal):
#   /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal [--wait-lock 600]
# Locally, without the server (paths are examples; test/out is git-ignored):
#   python -X utf8 server/overeni/demo-seal.py --n8n http://127.0.0.1:5678/webhook/pecet-dne \
#       --data test/out/overeni/data --state test/out/overeni/state --no-stamp
#   python -X utf8 server/overeni/demo-seal.py --sample test/out/overeni/sample [--no-stamp]
#   python -X utf8 server/overeni/demo-seal.py --check test/out/overeni/data
# --sample builds three days of made-up receipts with the same rules (index.json says "sample": true) and stamps
# only the newest day file on the public calendars. --check verifies a data folder offline. Exit codes: 0 when
# everything worked or only a later retry is needed (409, calendars down, upgrade pending, lock busy); 1 on a hard
# failure (n8n unreachable or invalid output, cross-check mismatch, a write error, a published file gone or
# anchors.json unreadable, a day file or .ots changed outside the job, an unexpected error in a step); 3 when
# --wait-lock ran out and the run did nothing. No step's failure keeps the trim and the index from running, and both
# run before any OpenTimestamps work.
# The job keeps a journal of what it did to the public files (<state>/journal.jsonl; the newest 100 events are
# index.json's "log") and checks every run that no day file or .ots changed without it (the tripwire, 6.5). The state
# records each change before the job makes it (write-ahead, "pending"), so a crash between the two loses no event.
import argparse
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone

try:
    from opentimestamps.core.notary import BitcoinBlockHeaderAttestation
    from opentimestamps.core.serialize import BytesDeserializationContext
    from opentimestamps.core.timestamp import DetachedTimestampFile

    OTS_LIB = True
except Exception:  # outside the venv (local tests): a .ots is then checked by its header only
    OTS_LIB = False

DEFAULT_WEBHOOK = "http://127.0.0.1:5678/webhook/pecet-dne"
DEFAULT_DATA = "/var/lib/demo-overeni"
DEFAULT_STATE = "/var/lib/demo-seal"
DEFAULT_EXPLORERS = "https://mempool.space,https://blockstream.info"
USER_AGENT = "demo-seal/1"
ZERO = "0" * 64
MAX_SAFE = 2**53 - 1
KEEP_HOURS = 168
KEEP_DAYS = 7
SEAL_DELAY = timedelta(minutes=30)
LATE_AFTER = timedelta(days=6)
MAX_ANSWER = 64 * 1024 * 1024
CALENDAR_TIMEOUT = 20  # seconds for one calendar request inside "ots upgrade" (OTS_PATCH)
EXIT_BUSY = 3  # --wait-lock ran out (the deploy's run fails on it); a cron run without --wait-lock exits 0 when busy
JOURNAL_NAME = "journal.jsonl"
PENDING_NAME = "journal.pending.jsonl"  # this run's events while journal.jsonl cannot be read; merged on the next read
JOURNAL_KEEP = 1000  # events kept in <state>/journal.jsonl
INDEX_LOG = 100  # the newest events, copied into index.json's "log"
# The journal's codes (4.7 of the design). Each event is exactly {"at", "code", "date"}: no free text.
JOURNAL_CODES = ("sealed", "stamped", "anchored", "checked", "mismatch", "day_changed", "ots_replaced",
                 "receipts_trimmed", "receipts_removed")
NO_ANCHOR = {"state": "none", "stamped": None, "block": None, "block_time": None, "checked": False}
# The ots client 0.7.2 asks the calendars for upgrades with no timeout (opentimestamps/calendar.py, get_timestamp:
# timeout=None) and skips a calendar only on URLError. One calendar that accepts the connection and never answers, or
# answers garbage, would hold or end "ots upgrade" before the calendars after it are asked, every hour, and the day
# would stay pending for good. The client therefore runs with this patch: each request gets CALENDAR_TIMEOUT, and any
# failure of one calendar (a read timeout, a reset, an answer that does not parse) becomes a URLError, so the client
# goes on to the next one. A 404 (CommitmentNotFoundError) passes as before.
# 0.7.2 also asks no calendar at all once the timestamp holds one Bitcoin attestation (cmds.upgrade_timestamp loops
# "while not is_timestamp_complete", and that is true for any Bitcoin attestation), so a day judged mismatch on the
# first calendar's attestation would never collect the others' still waiting behind their pending attestations. For a
# mismatch day the job sets ASK_ALL_ENV, and ask_every_calendar switches that check off: one pass over every pending
# attestation (the job never passes --wait). The client then exits 1 ("not complete"), which the job does not read.
ASK_ALL_ENV = "DEMO_SEAL_ASK_ALL"
OTS_PATCH = r'''
import os
import urllib.error
import opentimestamps.calendar as _calendar


def bound_calendars(seconds):
    original = _calendar.RemoteCalendar.get_timestamp

    def get_timestamp(self, commitment, timeout=None):
        try:
            return original(self, commitment, timeout=seconds if timeout is None else timeout)
        except (urllib.error.URLError, _calendar.CommitmentNotFoundError):
            raise
        except Exception as exc:
            raise urllib.error.URLError(exc)

    _calendar.RemoteCalendar.get_timestamp = get_timestamp


def ask_every_calendar():
    import otsclient.cmds as _cmds

    _cmds.is_timestamp_complete = lambda stamp, args: False
'''
OTS_MAIN = "import sys\nfrom otsclient.ots import main\nsys.exit(main())\n"


def ots_script(calendar_timeout):
    """The client as the job runs it: the patch, then the client's own main() (the tests use a shorter timeout)."""
    return (OTS_PATCH + "\nbound_calendars(%d)\nif os.environ.get(%r) == \"1\":\n    ask_every_calendar()\n"
            % (calendar_timeout, ASK_ALL_ENV) + OTS_MAIN)


OTS_RUN = ots_script(CALENDAR_TIMEOUT)

CATEGORIES = ("poptavka", "reklamace", "dotaz", "spam")
PRIORITIES = ("vysoka", "stredni", "nizka")
CHECKS = ("ico_invalid", "ico_missing", "message_empty", "message_truncated", "name_missing")
RECEIPT_KEYS = ("ares_found", "category", "checks", "fallback", "model", "n", "path", "priority", "prompt",
                "reason", "t", "v", "workflow")
DAY_KEYS = ("count", "date", "head", "invalid", "paths", "prev_root", "root", "v", "versions")
# re.ASCII: without it \d and \w also match other scripts' digits. fullmatch: "$" would accept a trailing newline.
# REASON_RE: the codes of REASON_CODES in src/logic/receipts.js, in its order (http_NNN as http_ plus a status).
# UNSENT_REASONS: the runs that sent no request to the AI, so their receipt has no prompt version. The tests on both
# sides (test_seal.py and test/unit/receipts.test.js) hold both to receipts.js.
REASON_RE = re.compile(r"ai_off|daily_cap|request_failed|http_[1-5][0-9][0-9]|refusal|stop_max_tokens|stop_other"
                       r"|bad_json|filter_down|other", re.ASCII)
UNSENT_REASONS = ("ai_off", "daily_cap", "filter_down")
MODEL_RE = re.compile(r"[a-z0-9][a-z0-9.-]{0,63}", re.ASCII)
HEX64_RE = re.compile(r"[0-9a-f]{64}", re.ASCII)
T_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", re.ASCII)
DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", re.ASCII)
CREATED_RE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z?",
                        re.ASCII)
# The columns a seal answer repeats in `rows` (src/logic/seal.js, SEAL_ROW_COLUMNS).
SEAL_ROW_COLUMNS = ("id", "createdAt", "updatedAt", "v", "path", "reason", "model", "fallback", "category", "priority",
                    "checks", "ares_found", "prompt", "workflow")
DAY_FILE_RE = re.compile(r"day-([0-9]{4}-[0-9]{2}-[0-9]{2})\.json", re.ASCII)
RECEIPTS_FILE_RE = re.compile(r"receipts-([0-9]{4}-[0-9]{2}-[0-9]{2})\.json", re.ASCII)
OTS_MAGIC = b"\x00OpenTimestamps\x00\x00Proof\x00\xbf\x89\xe2\xe8\x84\xe8\x92\x94"
AT_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", re.ASCII)
# last_error codes, most serious first (index.json shows the first one a run hit; 4.7 of the design).
ERROR_ORDER = ("day_changed", "data_missing", "cross_check", "n8n_error", "n8n_unreachable", "write_failed",
               "run_failed", "anchor_mismatch", "stamp_failed", "late_receipts")
HARD_ERRORS = {"day_changed", "data_missing", "cross_check", "n8n_error", "n8n_unreachable", "write_failed",
               "run_failed"}
NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class CanonError(ValueError):
    pass


class Invalid(ValueError):
    pass


class OtherDay(ValueError):
    pass


# ---------------------------------------------------------------------------------------------------------------
# The data contract (section 4): canonical form, hashes, receipts, the day header and the receipts file.


def _check_ascii(s):
    for ch in s:
        o = ord(ch)
        if o < 0x20 or o > 0x7E or ch == '"' or ch == "\\":
            raise CanonError("character outside printable ASCII: %r" % ch)


def canonical(x):
    """C(x) of 4.4: sorted keys, no spaces, printable ASCII strings, integers 0..2^53-1, booleans. Anything else
    raises CanonError. type() is used on purpose: isinstance(True, int) is true."""
    t = type(x)
    if t is bool:
        return "true" if x else "false"
    if t is int:
        if 0 <= x <= MAX_SAFE:
            return str(x)
        raise CanonError("integer out of range: %r" % x)
    if t is str:
        _check_ascii(x)
        return '"' + x + '"'
    if t is list:
        return "[" + ",".join(canonical(v) for v in x) + "]"
    if t is dict:
        parts = []
        for k in sorted(x):
            if type(k) is not str:
                raise CanonError("key is not a string: %r" % (k,))
            _check_ascii(k)
            parts.append('"' + k + '":' + canonical(x[k]))
        return "{" + ",".join(parts) + "}"
    raise CanonError("value not allowed: %r" % (x,))


def sha256_hex(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def entry_hash(prev, receipt):
    return sha256_hex("uctenka/1\n" + prev + "\n" + canonical(receipt))


def day_root(header):
    return sha256_hex("den/1\n" + canonical(header))


def day_file_text(day):
    return canonical(day) + "\n"


def parse_date(s):
    """A YYYY-MM-DD string that is a real date, else None (date.fromisoformat alone also takes 20261104)."""
    if type(s) is not str or not DATE_RE.fullmatch(s):
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def receipt_time(value):
    """createdAt as the receipt's t (YYYY-MM-DDTHH:MM:SS.mmmZ, UTC), or None. Like createdAtToT in
    src/logic/receipts.js: the ISO string the Data Table node returns, also with a space for the T, fewer millisecond
    digits or no Z (read as UTC, the stored zone); every part must be a real date and time."""
    if type(value) is not str:
        return None
    m = CREATED_RE.fullmatch(value)
    if not m:
        return None
    y, mo, d, h, mi, s, frac = m.groups()
    try:
        datetime(int(y), int(mo), int(d), int(h), int(mi), int(s))
    except ValueError:
        return None
    return "%s-%s-%sT%s:%s:%s.%sZ" % (y, mo, d, h, mi, s, (frac or "0").ljust(3, "0"))


def t_millis(t):
    """Milliseconds since the epoch of a receipt's t, or None."""
    if type(t) is not str or not T_RE.fullmatch(t):
        return None
    try:
        d = datetime(int(t[0:4]), int(t[5:7]), int(t[8:10]), int(t[11:13]), int(t[14:16]), int(t[17:19]),
                     int(t[20:23]) * 1000, tzinfo=timezone.utc)
    except ValueError:
        return None
    return int(d.timestamp()) * 1000 + int(t[20:23])


def validate_receipt(r):
    """Raises Invalid unless r is a receipt v1 of 4.2 (exactly 13 keys, each within its rule)."""
    if type(r) is not dict or sorted(r) != list(RECEIPT_KEYS):
        raise Invalid("keys")
    if type(r["v"]) is not int or r["v"] != 1:
        raise Invalid("v")
    n = r["n"]
    if type(n) is not int or not 1 <= n <= MAX_SAFE:
        raise Invalid("n")
    if t_millis(r["t"]) is None:
        raise Invalid("t")
    for key in ("path", "reason", "model", "category", "priority", "prompt", "workflow"):
        if type(r[key]) is not str:
            raise Invalid(key)
    for key in ("ares_found", "fallback"):
        if type(r[key]) is not bool:
            raise Invalid(key)
    path = r["path"]
    if path not in ("claude", "rules"):
        raise Invalid("path")
    if path == "claude":
        if r["reason"] != "":
            raise Invalid("reason")
        if not MODEL_RE.fullmatch(r["model"]):
            raise Invalid("model")
    else:
        if not REASON_RE.fullmatch(r["reason"]):
            raise Invalid("reason")
        if r["model"] != "":
            raise Invalid("model")
        if r["fallback"]:
            raise Invalid("fallback")
    if r["category"] not in CATEGORIES:
        raise Invalid("category")
    if r["priority"] not in PRIORITIES:
        raise Invalid("priority")
    checks = r["checks"]
    if type(checks) is not list or any(type(c) is not str or c not in CHECKS for c in checks):
        raise Invalid("checks")
    if checks != sorted(set(checks)):
        raise Invalid("checks_order")
    if r["prompt"] != "" and not HEX64_RE.fullmatch(r["prompt"]):
        raise Invalid("prompt")
    needs_prompt = path == "claude" or r["reason"] not in UNSENT_REASONS
    if needs_prompt != (r["prompt"] != ""):
        raise Invalid("prompt_rule")
    if not HEX64_RE.fullmatch(r["workflow"]):
        raise Invalid("workflow")


def _text_column(row, key):
    value = row.get(key)
    return "" if value is None else value  # null in a string column reads as ""; other types fail validation


def row_to_receipt(row):
    """The receipt of one Data Table row (4.2), or Invalid."""
    if type(row) is not dict:
        raise Invalid("row")
    checks = _text_column(row, "checks")
    checks = ([] if checks == "" else checks.split(",")) if type(checks) is str else None
    receipt = {
        "ares_found": row.get("ares_found"),
        "category": _text_column(row, "category"),
        "checks": checks,
        "fallback": row.get("fallback"),
        "model": _text_column(row, "model"),
        "n": row.get("id"),
        "path": _text_column(row, "path"),
        "priority": _text_column(row, "priority"),
        "prompt": _text_column(row, "prompt"),
        "reason": _text_column(row, "reason"),
        "t": receipt_time(row.get("createdAt")),
        "v": row.get("v"),
        "workflow": _text_column(row, "workflow"),
    }
    validate_receipt(receipt)
    return receipt


def chain(prev_root, receipts):
    """[{receipt, entry_hash}] for receipts already in order, and the head."""
    prev = prev_root
    entries = []
    for receipt in receipts:
        prev = entry_hash(prev, receipt)
        entries.append({"receipt": receipt, "entry_hash": prev})
    return entries, prev


def seal_day(day, prev_root, rows):
    """What the seal webhook returns for day D (4.5, 4.6, 4.8) from the rows of day D: (day object with root, exact
    day file text, receipts file, invalid_ids). A row of another day raises OtherDay: the read itself was wrong.
    Like sealDay in src/logic/seal.js: order by t, then n, then C(receipt); invalid_ids holds the ids of the invalid
    rows that are integers from 0 to 2^53 - 1, ascending (other ids are only counted)."""
    if parse_date(day) is None or type(prev_root) is not str or not HEX64_RE.fullmatch(prev_root):
        raise ValueError("bad day or prev_root")
    if type(rows) is not list:
        raise ValueError("rows is not a list")
    receipts = []
    invalid = 0
    invalid_ids = []
    for row in rows:
        t = receipt_time(row.get("createdAt")) if type(row) is dict else None
        if t is None or t[:10] != day:
            raise OtherDay("row %r is not of %s" % (row.get("id") if type(row) is dict else row, day))
        try:
            receipts.append(row_to_receipt(row))
        except Invalid:
            invalid += 1
            n = row.get("id")
            if type(n) is int and 0 <= n <= MAX_SAFE:
                invalid_ids.append(n)
    invalid_ids.sort()
    receipts.sort(key=lambda r: (r["t"], r["n"], canonical(r)))
    entries, head = chain(prev_root, receipts)
    header = {
        "count": len(receipts),
        "date": day,
        "head": head,
        "invalid": invalid,
        "paths": {"claude": sum(1 for r in receipts if r["path"] == "claude"),
                  "rules": sum(1 for r in receipts if r["path"] == "rules")},
        "prev_root": prev_root,
        "v": 1,
        "versions": {"prompt": sorted({r["prompt"] for r in receipts if r["prompt"]}),
                     "workflow": sorted({r["workflow"] for r in receipts if r["workflow"]})},
    }
    day_obj = dict(header, root=day_root(header))
    receipts_file = {"v": 1, "date": day, "prev_root": prev_root, "start_hash": prev_root, "dropped": 0,
                     "receipts": entries}
    return day_obj, day_file_text(day_obj), receipts_file, invalid_ids


def seal_answer(day, prev_root, read_rows):
    """The whole webhook answer for the rows the Data Table read returned (days D - 1 and D), as (status, body):
    what n8n's sealDay does. Used by --sample and to check the shared vectors."""
    before = (parse_date(day) - timedelta(days=1)).isoformat()
    day_rows = []
    previous = outside = 0
    for row in read_rows:
        if type(row) is not dict:
            outside += 1
            continue
        if not row:
            continue  # the {} item of "always output data"
        t = receipt_time(row.get("createdAt")) or ""
        if t[:10] == day:
            day_rows.append(row)
        elif t[:10] == before:
            previous += 1
        else:
            outside += 1
    if outside:
        return 500, {"ok": False, "error": "rows_outside_day", "rows_outside": outside}
    day_obj, text, rf, invalid_ids = seal_day(day, prev_root, day_rows)
    rows = [{k: r[k] for k in SEAL_ROW_COLUMNS if k in r} for r in day_rows]
    return 200, {"ok": True, "date": day, "day": day_obj, "day_file": text, "receipts_file": rf, "rows": rows,
                 "previous_day_rows": previous, "invalid_ids": invalid_ids}


def trim_receipts(rf, cutoff_ms):
    """The receipts file without the receipts older than the cutoff (4.6): (changed, file or None when empty)."""
    receipts = rf["receipts"]
    k = 0
    while k < len(receipts):
        ms = t_millis(receipts[k]["receipt"]["t"])
        if ms is None or ms >= cutoff_ms:
            break
        k += 1
    if k == 0:
        return False, (rf if receipts else None)
    if k == len(receipts):
        return True, None
    out = dict(rf)
    out["start_hash"] = receipts[k - 1]["entry_hash"]
    out["dropped"] = rf["dropped"] + k
    out["receipts"] = receipts[k:]
    return True, out


def validate_day(day, expect_date=None):
    """Problems with a day object (empty list: fine)."""
    problems = []
    if type(day) is not dict or sorted(day) != list(DAY_KEYS):
        return ["keys"]
    if type(day["v"]) is not int or day["v"] != 1:
        problems.append("v")
    if parse_date(day["date"]) is None or (expect_date and day["date"] != expect_date):
        problems.append("date")
    for key in ("count", "invalid"):
        if type(day[key]) is not int or not 0 <= day[key] <= MAX_SAFE:
            problems.append(key)
    for key in ("prev_root", "head", "root"):
        if type(day[key]) is not str or not HEX64_RE.fullmatch(day[key]):
            problems.append(key)
    paths = day["paths"]
    if (type(paths) is not dict or sorted(paths) != ["claude", "rules"]
            or any(type(v) is not int or v < 0 for v in paths.values())
            or (type(day["count"]) is int and sum(paths.values()) != day["count"])):
        problems.append("paths")
    versions = day["versions"]
    if type(versions) is not dict or sorted(versions) != ["prompt", "workflow"]:
        problems.append("versions")
    else:
        for v in versions.values():
            if (type(v) is not list or any(type(h) is not str or not HEX64_RE.fullmatch(h) for h in v)
                    or v != sorted(set(v))):
                problems.append("versions")
                break
    if not problems:
        if day["count"] == 0 and day["head"] != day["prev_root"]:
            problems.append("head")
        header = {k: v for k, v in day.items() if k != "root"}
        try:
            if day_root(header) != day["root"]:
                problems.append("root")
        except CanonError:
            problems.append("canonical")
    return problems


def check_receipts_file(day, rf):
    """Problems with a published receipts file against its day object (empty list: fine)."""
    if type(rf) is not dict or sorted(rf) != ["date", "dropped", "prev_root", "receipts", "start_hash", "v"]:
        return ["keys"]
    problems = []
    if rf["v"] != 1 or type(rf["v"]) is not int:
        problems.append("v")
    if rf["date"] != day["date"]:
        problems.append("date")
    if rf["prev_root"] != day["prev_root"]:
        problems.append("prev_root")
    if type(rf["dropped"]) is not int or rf["dropped"] < 0:
        return problems + ["dropped"]
    if type(rf["start_hash"]) is not str or not HEX64_RE.fullmatch(rf["start_hash"]):
        problems.append("start_hash")
    if rf["dropped"] == 0 and rf["start_hash"] != rf["prev_root"]:
        problems.append("start_hash")
    if type(rf["receipts"]) is not list or not rf["receipts"]:
        return problems + ["receipts"]
    prev = rf["start_hash"]
    last_key = None
    kept = []
    for i, item in enumerate(rf["receipts"]):
        if type(item) is not dict or sorted(item) != ["entry_hash", "receipt"]:
            problems.append("item %d" % i)
            continue
        receipt = item["receipt"]
        try:
            validate_receipt(receipt)
        except Invalid as exc:
            problems.append("receipt %d: %s" % (i, exc))
            continue
        if receipt["t"][:10] != day["date"]:
            problems.append("receipt %d: t not on %s" % (i, day["date"]))
        key = (receipt["t"], receipt["n"])
        if last_key is not None and key < last_key:
            problems.append("receipt %d: order" % i)
        last_key = key
        prev = entry_hash(prev, receipt)
        if prev != item["entry_hash"]:
            problems.append("receipt %d: entry_hash" % i)
        kept.append(receipt)
    if rf["dropped"] + len(rf["receipts"]) != day["count"]:
        problems.append("count")
    if prev != day["head"]:
        problems.append("head")
    paths = {"claude": sum(1 for r in kept if r["path"] == "claude"),
             "rules": sum(1 for r in kept if r["path"] == "rules")}
    prompts = sorted({r["prompt"] for r in kept if r["prompt"]})
    workflows = sorted({r["workflow"] for r in kept if r["workflow"]})
    if rf["dropped"] == 0:
        if paths != day["paths"]:
            problems.append("paths")
        if prompts != day["versions"]["prompt"] or workflows != day["versions"]["workflow"]:
            problems.append("versions")
    else:
        if any(paths[k] > day["paths"].get(k, 0) for k in paths):
            problems.append("paths")
        if not set(prompts) <= set(day["versions"]["prompt"]) or not set(workflows) <= set(day["versions"]["workflow"]):
            problems.append("versions")
    return problems


def _no_constants(name):
    raise ValueError("JSON constant not allowed: %s" % name)


def _no_duplicates(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError("duplicate key %r" % k)
        out[k] = v
    return out


def strict_json(data):
    """json.loads without NaN, Infinity and duplicate keys. Nesting too deep for the decoder raises ValueError too
    (json raises RecursionError, which no caller's "except ValueError" would catch: a file of 200000 "[" in
    anchors.json once kept every run from its trim and its index)."""
    if isinstance(data, (bytes, bytearray)):
        data = data.decode("utf-8")
    try:
        return json.loads(data, parse_constant=_no_constants, object_pairs_hook=_no_duplicates)
    except RecursionError:
        raise ValueError("JSON nested too deeply") from None


def json_bytes(obj):
    return (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def same_canonical(a, b):
    try:
        return canonical(a) == canonical(b)
    except CanonError:
        return False


def ots_digest(data):
    """The SHA-256 file digest in a .ots file's header, or None (DetachedTimestampFile: magic, version 1, op 0x08)."""
    head = OTS_MAGIC + b"\x01\x08"
    if len(data) < len(head) + 32 or not data.startswith(head):
        return None
    return data[len(head):len(head) + 32]


def ots_parse(data):
    """The whole .ots through the opentimestamps library (trailing bytes refused), or None if it does not parse."""
    if not OTS_LIB:
        return None
    try:
        return DetachedTimestampFile.deserialize(BytesDeserializationContext(data))
    except Exception:
        return None


def ots_ok(data, day_bytes):
    """A .ots belongs to the day file: header digest is the file's SHA-256, and the library parses it (when there)."""
    if ots_digest(data) != hashlib.sha256(day_bytes).digest():
        return False
    if OTS_LIB:
        parsed = ots_parse(data)
        return parsed is not None and parsed.file_digest == hashlib.sha256(day_bytes).digest()
    return True


def bitcoin_attestations(data):
    """Every (block height, Merkle root as an explorer prints it) among the .ots's Bitcoin attestations, lowest height
    first; [] when there is none or the file does not parse. ots verify tries them in the same order and accepts the
    first one that checks out, so the job does the same (Run.judge)."""
    parsed = ots_parse(data)
    if parsed is None:
        return []
    return sorted({(att.height, msg[::-1].hex()) for msg, att in parsed.timestamp.all_attestations()
                   if isinstance(att, BitcoinBlockHeaderAttestation)})


def valid_event(e):
    """A journal event: exactly {"at", "code", "date"}, the time in UTC to the second, a code of JOURNAL_CODES."""
    return (type(e) is dict and sorted(e) == ["at", "code", "date"] and type(e["at"]) is str
            and AT_RE.fullmatch(e["at"]) is not None and type(e["code"]) is str and e["code"] in JOURNAL_CODES
            and parse_date(e["date"]) is not None)


def iso_z(t):
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def block_time_of(ts):
    """A block header's timestamp (seconds, as an explorer prints it) as ISO UTC, or None. Only an int of 32 bits can
    be a header time: an explorer that answered in milliseconds, with a float or with a huge number would otherwise
    make the conversion raise (ValueError or OverflowError on Linux, OSError on Windows)."""
    if type(ts) is not int or not 0 < ts < 2**32:
        return None
    try:
        return iso_z(datetime.fromtimestamp(ts, timezone.utc))
    except (ValueError, OverflowError, OSError):
        return None


def utc_now():
    return datetime.now(timezone.utc)


def log(*parts):
    print("demo-seal:", *parts, flush=True)


# ---------------------------------------------------------------------------------------------------------------
# Files: every published file is written to a temporary file in the data folder, made 0644, synced, then renamed
# (os.replace) or linked create-only (os.link). mkstemp makes 0600 files, which nginx (www-data) could not read.


def write_temp(folder, data, mode):
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=folder)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, mode)
        else:
            os.chmod(tmp, mode)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return tmp


def sync_folder(folder):
    if os.name != "posix":
        return
    fd = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def replace_file(folder, name, data, mode=0o644):
    tmp = write_temp(folder, data, mode)
    try:
        os.replace(tmp, os.path.join(folder, name))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    sync_folder(folder)


def create_file(folder, name, data):
    """Create-only publish: 'created', 'same' (already there with these bytes) or 'different'."""
    final = os.path.join(folder, name)
    tmp = write_temp(folder, data, 0o644)
    try:
        os.link(tmp, final)
        result = "created"
    except FileExistsError:
        with open(final, "rb") as f:
            result = "same" if f.read() == data else "different"
    finally:
        os.unlink(tmp)
    sync_folder(folder)
    return result


def read_bytes(path):
    with open(path, "rb") as f:
        return f.read()


# ---------------------------------------------------------------------------------------------------------------
# The lock: flock on Linux (the server), msvcrt on Windows (local tests).


class Lock:
    def __init__(self, path):
        self.f = open(path, "a+b")

    def try_acquire(self):
        try:
            if os.name == "posix":
                import fcntl

                fcntl.flock(self.f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                import msvcrt

                self.f.seek(0)
                msvcrt.locking(self.f.fileno(), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False

    def close(self):
        self.f.close()


def acquire_lock(path, wait_seconds):
    lock = Lock(path)
    deadline = time.monotonic() + max(0, wait_seconds)
    while not lock.try_acquire():
        left = deadline - time.monotonic()
        if left <= 0:
            lock.close()
            return None
        time.sleep(min(1.0, left))
    return lock


# ---------------------------------------------------------------------------------------------------------------
# One run (6.2): tripwire, seal, trim, index, then stamp, upgrade and the index again.


def sample_rows(days):
    """Made-up rows for --sample and the tests' fixture, built from fixed values. The first day holds the two
    receipts of the design's worked example (4.9), the second day none, the third five rows, one of them invalid."""
    prompt = sha256_hex("example prompt")
    build = sha256_hex("example build")
    build2 = sha256_hex("example build 2")
    base = {"v": 1, "path": "claude", "reason": "", "model": "claude-haiku-5-5", "fallback": False,
            "category": "poptavka", "priority": "stredni", "checks": "", "ares_found": True, "prompt": prompt,
            "workflow": build}

    def row(day, n, clock, **changes):
        out = dict(base, id=n, createdAt="%sT%sZ" % (day, clock), updatedAt="%sT%sZ" % (day, clock))
        out.update(changes)
        return out

    d1, d2, d3 = days
    rules = {"path": "rules", "model": "", "prompt": ""}
    return {
        d1: [row(d1, 42, "17:40:55.007", category="spam", priority="nizka", checks="ico_missing",
                 ares_found=False, reason="daily_cap", **rules),
             row(d1, 41, "09:12:03.512")],
        d2: [],
        d3: [row(d3, 43, "08:05:19.204", priority="vysoka"),
             row(d3, 44, "10:47:02.950", category="reklamace", checks="ico_invalid", ares_found=False,
                 **dict(rules, reason="http_529", prompt=prompt)),
             row(d3, 45, "12:30:41.118", category="neznamy"),
             row(d3, 46, "15:02:33.676", category="dotaz", priority="nizka", workflow=build2),
             row(d3, 47, "21:16:08.031", category="spam", priority="nizka", checks="ico_missing,message_truncated",
                 ares_found=False, workflow=build2, **dict(rules, reason="ai_off"))],
    }


class Run:
    def __init__(self, args):
        self.args = args
        self.now = args.now or utc_now()
        self.data = os.path.abspath(args.data)
        self.state_dir = os.path.abspath(args.state)
        self.work = os.path.join(self.state_dir, "work")
        self.cache = os.path.join(self.state_dir, "ots-cache")
        self.state_path = os.path.join(self.state_dir, "anchors.json")
        self.errors = []
        self.state = None
        self.sample = None  # {date: rows} in --sample mode
        self.explorers = [u.rstrip("/") for u in args.explorers.split(",") if u.strip()]
        if args.ots:
            # The client runs with the work folder as its working directory, so a relative path is made absolute.
            ots = os.path.abspath(args.ots) if os.path.exists(args.ots) else args.ots
            self.ots_cmd = [sys.executable, "-I", ots] if ots.endswith(".py") else [ots]
        else:
            # The calendar patch applies only here; an --ots script (the tests' fake, the Windows shim) runs as it is.
            self.ots_cmd = [sys.executable, "-I", "-c", OTS_RUN]
        self.no_ots_lib_logged = False
        self.journal_path = os.path.join(self.state_dir, JOURNAL_NAME)
        self.pending_path = os.path.join(self.state_dir, PENDING_NAME)
        self.events = []  # the journal, oldest first (only this run's events while journal.jsonl cannot be read)
        self.unsaved = 0  # the newest events of self.events not written anywhere yet: the index does not show them
        self.journal_dirty = False  # journal.jsonl must be rewritten
        self.journal_ok = False  # True once journal.jsonl was read (or is not there): a journal never read is kept
        self.pending_merged = False  # journal.pending.jsonl was merged: removed once journal.jsonl holds it
        self.last_at = None  # the newest event's "at": no event is ever dated before it
        self.trimmed_days = set()  # one receipts_trimmed event per day and run
        self.old_days = {}  # the previous index.json's days entries, by date
        self.old_log = []  # and its log

    # -- bookkeeping
    def error(self, code, day=None, detail=""):
        self.errors.append((code, day))
        log("error", code, day or "-", detail)

    def journal(self, code, day):
        """Adds one event to the journal: something the job did to a day's public files, or found changed. Its "at" is
        the run's clock, but never before the event before it: after the clock was stepped back the log stays in
        order (4.7)."""
        if code not in JOURNAL_CODES or parse_date(day) is None:
            raise ValueError("not a journal event: %r %r" % (code, day))
        at = iso_z(self.now)
        if self.last_at is not None and at < self.last_at:
            log("the clock (%s) is behind the journal's newest event (%s); the event is dated %s"
                % (at, self.last_at, self.last_at))
            at = self.last_at
        self.last_at = at
        self.events.append({"at": at, "code": code, "date": day})
        del self.events[:-JOURNAL_KEEP]
        self.unsaved = min(self.unsaved + 1, len(self.events))
        self.journal_dirty = True
        log("journal:", code, day)

    def read_events(self, raw):
        """(events, bad lines) of a journal file's bytes: one event per line, each later than or as late as the one
        before it."""
        events, bad = [], 0
        for line in raw.decode("utf-8", "replace").split("\n"):
            if not line:
                continue
            try:
                event = strict_json(line)
            except ValueError:
                event = None
            if valid_event(event) and (not events or event["at"] >= events[-1]["at"]):
                events.append(event)
            else:
                bad += 1
        return events, bad

    def load_journal(self):
        """Reads <state>/journal.jsonl (one event per line, oldest first). Only the job writes it, so a line that is
        not an event, or an event out of order, means someone else did: the file is kept beside it for a person
        (write_failed), and the valid events go on. Then the events a run saved to journal.pending.jsonl because it
        could not read the journal are added. Any other read error leaves journal_ok false: this run's events then go
        to journal.pending.jsonl and the index keeps the log it had (save_journal, build_index)."""
        try:
            raw = read_bytes(self.journal_path)
        except FileNotFoundError:
            raw = b""
        events, bad = self.read_events(raw)
        if bad:
            kept = "%s.bad-%s" % (JOURNAL_NAME, iso_z(self.now).replace("-", "").replace(":", ""))
            replace_file(self.state_dir, kept, raw, 0o600)  # if this fails, the journal is left as it is
            self.journal_dirty = True
            self.error("write_failed", None, "%s had %d line(s) that are not journal events; the file is kept as %s"
                       % (JOURNAL_NAME, bad, kept))
        events = events[-JOURNAL_KEEP:]
        try:
            pending, _ = self.read_events(read_bytes(self.pending_path))
        except FileNotFoundError:
            pending = []
        if pending and events[-len(pending):] == pending:
            os.unlink(self.pending_path)  # a run stopped after saving the journal and before removing it
        elif pending:
            for e in pending:
                if events and e["at"] < events[-1]["at"]:
                    e["at"] = events[-1]["at"]
                events.append(e)
            events = events[-JOURNAL_KEEP:]
            self.journal_dirty = self.pending_merged = True
            log("%d event(s) from %s added to the journal" % (len(pending), PENDING_NAME))
        self.events = events
        self.last_at = events[-1]["at"] if events else None
        self.journal_ok = True

    def save_journal(self):
        """Rewrites the journal atomically (temporary file, fsync, rename) when it changed. Events are only ever
        appended; past JOURNAL_KEEP the oldest go. While journal.jsonl cannot be read, this run's events are appended
        to journal.pending.jsonl instead (fsync), so they are not lost."""
        if self.journal_ok:
            if not self.journal_dirty:
                return
            data = "".join(json.dumps(e, sort_keys=True, separators=(",", ":")) + "\n" for e in self.events)
            replace_file(self.state_dir, JOURNAL_NAME, data.encode("utf-8"), 0o600)
            self.journal_dirty = False
            self.unsaved = 0
            if self.pending_merged:
                try:
                    os.unlink(self.pending_path)
                except FileNotFoundError:
                    pass
                self.pending_merged = False
            return
        if not self.unsaved:
            return
        new = self.events[len(self.events) - self.unsaved:]
        data = "".join(json.dumps(e, sort_keys=True, separators=(",", ":")) + "\n" for e in new).encode("utf-8")
        fd = os.open(self.pending_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_BINARY", 0), 0o600)
        with os.fdopen(fd, "ab") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        sync_folder(self.state_dir)
        self.unsaved = 0
        log("%s could not be read; %d event(s) kept in %s" % (JOURNAL_NAME, len(new), PENDING_NAME))

    def load_old_index(self):
        """The previous run's index.json: what it said stands for what this run cannot read (build_index)."""
        try:
            old = strict_json(read_bytes(self.path("index.json")))
        except (OSError, ValueError):
            return
        if type(old) is not dict:
            return
        for e in old.get("days") if type(old.get("days")) is list else []:
            if type(e) is dict and type(e.get("day")) is dict and parse_date(e["day"].get("date")) is not None:
                self.old_days[e["day"]["date"]] = e
        events = [e for e in old.get("log") if valid_event(e)] if type(old.get("log")) is list else []
        if [e["at"] for e in events] == sorted(e["at"] for e in events):
            self.old_log = events[-INDEX_LOG:]

    def last_error(self):
        if not self.errors:
            return None
        code, day = min(self.errors, key=lambda e: ERROR_ORDER.index(e[0]))
        return {"at": iso_z(self.now), "code": code, "date": day}

    def day_dates(self):
        out = []
        for name in os.listdir(self.data):
            m = DAY_FILE_RE.fullmatch(name)
            if m and parse_date(m.group(1)):
                out.append(m.group(1))
        return sorted(out)

    def path(self, name):
        return os.path.join(self.data, name)

    def day_state(self, day):
        return self.state["days"].setdefault(day, {})

    def load_state(self):
        if not os.path.exists(self.state_path):
            return {"v": 1, "last_sealed": None, "days": {}}
        state = strict_json(read_bytes(self.state_path))
        if type(state) is not dict or type(state.get("days")) is not dict:
            raise ValueError("anchors.json has the wrong shape")
        state.setdefault("last_sealed", None)
        return state

    def save_state(self):
        # The journal first: after a crash between the two, an event can be on record before the state shows it
        # (the next run finds the file and goes on without repeating it), never the other way round.
        self.save_journal()
        replace_file(self.state_dir, "anchors.json",
                     (json.dumps(self.state, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode("utf-8"),
                     0o600)

    # -- 0. start
    def main(self):
        os.makedirs(self.data, mode=0o755, exist_ok=True)
        os.makedirs(self.state_dir, mode=0o700, exist_ok=True)
        if os.stat(self.data).st_dev != os.stat(self.state_dir).st_dev:
            self.error("write_failed", None, "data and state folders are on different filesystems")
            return 1
        lock = acquire_lock(os.path.join(self.state_dir, "lock"), self.args.wait_lock)
        if lock is None:
            if self.args.wait_lock > 0:
                # The deploy waits for a cron run and then needs this run to have happened: not a success.
                log("busy: another run kept the lock for all of --wait-lock %d s; this run did nothing (exit %d)"
                    % (self.args.wait_lock, EXIT_BUSY))
                return EXIT_BUSY
            log("busy: another run holds the lock")
            return 0
        try:
            return self.locked_run()
        finally:
            lock.close()

    def step(self, what, fn, day=None):
        """Runs one step. Its exception is logged and recorded (write_failed for a file error, run_failed for anything
        else), never passed on: no step may keep the trim and the index from running, or a receipt would stay public
        past 168 hours and no last_error would show (an explorer's odd answer once did exactly that)."""
        try:
            fn()
            return True
        except OSError as exc:
            self.error("write_failed", day, "%s: %s" % (what, exc))
        except Exception as exc:
            self.error("run_failed", day, "%s: %s: %s" % (what, type(exc).__name__, exc))
            for line in traceback.format_exc().rstrip().splitlines():
                log("  " + line)
        return False

    def clear_work(self):
        shutil.rmtree(self.work, ignore_errors=True)
        os.makedirs(self.work, mode=0o700, exist_ok=True)
        for folder in (self.data, self.state_dir):
            for name in os.listdir(folder):
                if name.startswith(".tmp-"):
                    os.unlink(os.path.join(folder, name))

    def locked_run(self):
        self.step("work folder", self.clear_work)
        self.load_old_index()
        self.step("journal", self.load_journal)
        if not self.journal_ok:
            self.last_at = self.old_log[-1]["at"] if self.old_log else None
        try:
            self.state = self.load_state()
        except Exception as exc:  # any content at all: the trim and the index below must still run
            self.error("data_missing", None, "anchors.json unreadable (%s: %s): restore it from the backup"
                       % (type(exc).__name__, exc))
            self.state = None
        if self.state is not None:
            # The tripwire before the seal: no new day is chained onto a day file that changed outside the job.
            self.step("tripwire", self.tripwire)
            self.step("seal", self.seal)
        # Always, whatever happened above, and before any OpenTimestamps work: a calendar or an explorer that hangs,
        # or the cron line's "timeout 45m", can then never keep a receipt public past 168 hours or the index stale.
        self.step("trim", self.trim)
        if self.state is not None:
            self.step("standing alerts", self.standing_alerts)  # before the first index: it shows them too
        self.publish()
        if self.state is not None and not self.args.no_stamp:
            self.step("stamp", self.stamp)
            self.step("upgrade", self.upgrade)
        self.publish()
        hard = [code for code, _ in self.errors if code in HARD_ERRORS]
        log("done%s" % ("" if not self.errors else ": " + ", ".join(sorted({c for c, _ in self.errors}))))
        return 1 if hard else 0

    def publish(self):
        """The state (the journal first), then index.json, which shows both."""
        if self.state is not None:
            self.step("anchors.json", self.save_state)
        else:
            self.step("journal", self.save_journal)
        self.step("index", self.write_index)

    def standing_alerts(self):
        """Alerts that stay until a person acts: a mismatch and a changed day file are reported by every run, so the
        index's last_error does not clear on its own an hour later."""
        for day, st in sorted(self.state["days"].items()):
            if type(st) is not dict:
                continue
            anchor = st.get("anchor")
            if (type(anchor) is dict and anchor.get("state") == "mismatch"
                    and ("anchor_mismatch", day) not in self.errors):
                self.error("anchor_mismatch", day, "the explorers still contradict every Bitcoin attestation")
            if st.get("intact", True) is not True and ("day_changed", day) not in self.errors:
                self.error("day_changed", day, "still marked as changed outside the job")

    # -- 1. the tripwire
    def tripwire(self):
        """Every day file the job published, against the SHA-256 the job recorded before it linked it, and every
        .ots against the SHA-256 of the bytes the job published last. The job never rewrites a day file (create-only
        link) and replaces a .ots only with its own upgrade, so a difference is a change it did not make: only a
        person with root on the server could. This cannot stop that person; it records the change and keeps the job
        from building on it. The first run after the tripwire existed records the references of the days sealed
        before it (trust on first use, "tripwire": true in the state once done); from then on a day file or .ots with
        no reference on record is one the job never published."""
        migrating = self.state.get("tripwire") is not True
        present = set(self.day_dates())
        known = {d for d, st in self.state["days"].items()
                 if type(st) is dict and parse_date(d) is not None and (st.get("sealed") or st.get("pending"))}
        done = True
        for day in sorted(present | known):
            done = self.step("tripwire %s" % day, lambda: self.tripwire_day(day, day in present, migrating), day) \
                and done
        if migrating and done:
            self.state["tripwire"] = True
            log("tripwire: every published day file and .ots now has its SHA-256 on record")

    def tripwire_day(self, day, present, migrating):
        st = self.day_state(day)
        self.resolve_pending(day, st, present)
        if st.get("pending") == "sealed":
            return  # its day file was never linked: the seal links it this run (6.2)
        if st.get("intact", True) is not True:
            self.error("day_changed", day, "marked as changed outside the job: nothing of this day is rewritten or "
                       "stamped again until a person checks it (server/README.md)")
            return
        if not present:
            self.error("data_missing", day, "day-%s.json, which the job published, is gone: restore it from "
                       "/var/backups/demo-overeni (server/README.md)" % day)
            return
        day_bytes = read_bytes(self.path("day-%s.json" % day))
        digest = hashlib.sha256(day_bytes).hexdigest()
        ots_path = self.path("day-%s.json.ots" % day)
        ots = read_bytes(ots_path) if os.path.exists(ots_path) else None
        stamped = ots_digest(ots) if ots is not None else None
        if "digest" not in st:
            last = self.state.get("last_sealed") or {}
            if not (migrating and (st.get("sealed") or day <= (last.get("date") or ""))):
                self.day_changed(day, "the job never linked it (no SHA-256 on record)")
                return
            # A day sealed before the tripwire existed: trust on first use. Its .ots, when it has a readable one, was
            # made from the file as the job linked it, so its digest is the better witness.
            st["digest"] = stamped.hex() if stamped is not None else digest
            st.setdefault("intact", True)
            log("%s: no digest on record (sealed before the tripwire); recorded now from its %s, trust on first use"
                % (day, ".ots" if stamped is not None else "day file"))
        if digest != st["digest"]:
            self.day_changed(day, "its SHA-256 is %s, the job linked %s" % (digest, st["digest"]))
            return
        if ots is None:
            if st.get("ots_sha"):
                self.error("data_missing", day, "day-%s.json.ots, which the job published, is gone: it is not stamped "
                           "again until a person restores it or removes its ots_sha (server/README.md)" % day)
            return
        if not ots_ok(ots, day_bytes):
            if stamped is not None and stamped.hex() != digest:
                # A .ots the job published was checked against this file; one for another file is not the job's.
                self.day_changed(day, "its .ots is for another file (%s)" % stamped.hex())
            else:
                self.replace_broken_ots(day)
            return
        sha = hashlib.sha256(ots).hexdigest()
        if "ots_sha" not in st and migrating:
            st["ots_sha"] = sha
            log("%s: its .ots's SHA-256 recorded now (none on record before the tripwire)" % day)
        if sha == st.get("ots_next"):
            st["ots_sha"] = sha  # the upgrade's rename happened, its state save did not
        st.pop("ots_next", None)
        if sha != st.get("ots_sha"):
            self.day_changed(day, "its .ots is not the one the job published (SHA-256 %s)" % sha)
            return
        self.reconcile_anchor(day, st, ots)

    def resolve_pending(self, day, st, present):
        """A change the state announced before the job made it ("pending", 6.2) and a run that stopped before
        recording it: journaled now if the file is there with the announced bytes, undone if it is not."""
        code = st.get("pending")
        if code == "sealed":
            if present and hashlib.sha256(read_bytes(self.path("day-%s.json" % day))).hexdigest() == st.get("digest"):
                st.pop("pending")
                self.journal("sealed", day)
                log("%s: its day file was linked by a run that stopped before recording it" % day)
            elif present:
                st.pop("pending")  # not the bytes the job was about to link: the digest check calls it day_changed
            return  # not linked yet: still pending, and the seal links it
        if code in ("stamped", "ots_replaced"):
            ots_path = self.path("day-%s.json.ots" % day)
            st.pop("pending")
            if not os.path.exists(ots_path):
                st.pop("ots_sha", None)  # never linked: stamped again (ots_broken, if set, stays)
                st["anchor"] = dict(NO_ANCHOR)
            elif hashlib.sha256(read_bytes(ots_path)).hexdigest() == st.get("ots_sha"):
                st.pop("ots_broken", None)
                self.journal(code, day)
                log("%s: its .ots was linked by a run that stopped before recording it" % day)
            return
        st.pop("pending", None)

    def reconcile_anchor(self, day, st, ots):
        """The anchor on record must be one the .ots holds: after a person put an older .ots back (server/README.md)
        the day goes back to pending, so the index never claims a block its .ots does not show."""
        anchor = st.get("anchor")
        if not OTS_LIB or type(anchor) is not dict or anchor.get("block") is None:
            return
        if any(h == anchor["block"] for h, _ in bitcoin_attestations(ots)):
            return
        log("%s: its .ots holds no attestation for block %s on record; back to pending" % (day, anchor["block"]))
        st["anchor"] = dict(NO_ANCHOR, state="pending", stamped=anchor.get("stamped"))

    def day_changed(self, day, why):
        """Sticky: intact stays false until a person sets it back in anchors.json; journaled once."""
        self.day_state(day)["intact"] = False
        self.journal("day_changed", day)
        self.error("day_changed", day, "%s changed outside the job: %s; nothing of this day is rewritten or "
                   "stamped again, and no new day is chained onto it" % (day, why))

    def replace_broken_ots(self, day):
        """A .ots that does not parse (cut off by a crash before its data reached the disk, or damaged later) beside
        an intact day file: it moves to <state>/broken/ for a person, and step 5 stamps the day again. The new .ots
        has a later block; the journal's ots_replaced says why. The state says so before the file moves, so a crash
        in between cannot turn the replacement into a plain "stamped"."""
        st = self.day_state(day)
        st["ots_broken"] = True
        st.pop("ots_sha", None)
        st.pop("ots_next", None)
        st["anchor"] = dict(NO_ANCHOR)
        self.save_state()
        folder = os.path.join(self.state_dir, "broken")
        os.makedirs(folder, mode=0o700, exist_ok=True)
        name = "day-%s.json.ots" % day
        kept = "%s.%s" % (name, iso_z(self.now).replace("-", "").replace(":", ""))
        os.replace(self.path(name), os.path.join(folder, kept))
        sync_folder(self.data)
        sync_folder(folder)
        log("%s: its .ots does not parse; moved to %s, the day is stamped again" % (day, os.path.join(folder, kept)))

    # -- 2. seal
    def newest_finished(self):
        """The newest day D whose next day's 00:30 UTC has passed."""
        return (self.now - SEAL_DELAY).date() - timedelta(days=1)

    def read_day(self, day):
        """The day object of a published day file, or None when the file is not canonical or its root is wrong."""
        try:
            text = read_bytes(self.path("day-%s.json" % day)).decode("utf-8")
            obj = strict_json(text)
        except (OSError, ValueError):
            return None
        if validate_day(obj, day) or day_file_text(obj) != text:
            return None
        return obj

    def seal(self):
        days = self.day_dates()
        last = days[-1] if days else None
        sealed = self.state.get("last_sealed")
        if sealed and (last is None or sealed.get("date", "") > last):
            self.error("data_missing", sealed.get("date"),
                       "anchors.json says %s is sealed but the newest day file is %s: restore the data folder from "
                       "/var/backups/demo-overeni rather than start a second chain" % (sealed.get("date"), last))
            return
        newest = self.newest_finished()
        if last is None:
            start = parse_date(self.args.genesis) if self.args.genesis else self.now.date() - timedelta(days=1)
            prev_root = ZERO
            if start > newest:
                log("genesis %s is not over yet (sealed from 00:30 UTC the day after)" % start.isoformat())
                return
        else:
            if self.day_state(last).get("intact", True) is not True:
                log("%s changed outside the job: no new day is chained onto it until a person checks it" % last)
                return  # the tripwire has reported day_changed
            obj = self.read_day(last)
            if obj is None:
                self.error("cross_check", last, "the newest day file does not recompute")
                return
            if sealed and sealed.get("date") == last and sealed.get("root") != obj["root"]:
                self.error("cross_check", last, "the newest day file's root differs from anchors.json")
                return
            prev_root = obj["root"]
            start = date.fromisoformat(last) + timedelta(days=1)
            if not sealed or sealed.get("date") != last:
                self.state["last_sealed"] = {"date": last, "root": prev_root}
        d = start
        while d <= newest:
            root = self.seal_one(d.isoformat(), prev_root)
            if root is None:
                return
            prev_root = root
            d += timedelta(days=1)

    def ask_n8n(self, day, prev_root):
        """(status, body) of the seal webhook; (None, None) when it could not be reached in time."""
        if self.sample is not None:
            return self.sample_answer(day, prev_root)
        body = json.dumps({"date": day, "prev_root": prev_root}).encode("utf-8")
        req = urllib.request.Request(self.args.n8n, data=body, method="POST",
                                     headers={"Content-Type": "application/json", "User-Agent": USER_AGENT})
        try:
            with NO_PROXY.open(req, timeout=self.args.webhook_timeout) as resp:
                return resp.status, resp.read(MAX_ANSWER + 1)
        except urllib.error.HTTPError as exc:
            exc.close()
            return exc.code, b""
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as exc:
            log("n8n:", type(exc).__name__, exc)
            return None, None

    def sample_answer(self, day, prev_root):
        prev_day = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
        status, answer = seal_answer(day, prev_root, self.sample.get(prev_day, []) + self.sample.get(day, []))
        return status, json.dumps(answer).encode("utf-8")

    def seal_one(self, day, prev_root):
        status, raw = self.ask_n8n(day, prev_root)
        if status == 409:
            log("%s: n8n says the day is not over yet (409); next hour" % day)
            return None
        if status in (400, 500):
            self.error("n8n_error", day, "HTTP %d" % status)
            return None
        if status != 200:
            self.error("n8n_unreachable", day, "no answer" if status is None else "HTTP %d" % status)
            return None
        if len(raw) > MAX_ANSWER:
            self.error("n8n_error", day, "answer too large")
            return None
        try:
            answer = strict_json(raw)
        except ValueError as exc:
            self.error("n8n_error", day, "answer is not JSON: %s" % exc)
            return None
        shape = (type(answer) is dict and answer.get("ok") is True and answer.get("date") == day
                 and type(answer.get("day")) is dict and type(answer.get("day_file")) is str
                 and type(answer.get("receipts_file")) is dict and type(answer.get("rows")) is list
                 and type(answer.get("previous_day_rows")) is int and answer["previous_day_rows"] >= 0
                 and type(answer.get("invalid_ids")) is list)
        if not shape:
            self.error("n8n_error", day, "answer has the wrong shape")
            return None
        # Recompute everything from the raw rows (section 2, item 7): a day file and its anchor are permanent.
        try:
            day_obj, text, rf, invalid = seal_day(day, prev_root, answer["rows"])
        except (OtherDay, ValueError) as exc:
            self.error("cross_check", day, str(exc))
            return None
        differ = []
        if answer["day_file"] != text:
            differ.append("day_file")
        if not same_canonical(answer["day"], day_obj):
            differ.append("day")
        if not same_canonical(answer["receipts_file"], rf):
            differ.append("receipts_file")
        if answer["invalid_ids"] != invalid or any(type(x) is not int for x in answer["invalid_ids"]):
            differ.append("invalid_ids")
        if differ:
            self.error("cross_check", day, "n8n and demo-seal differ in " + ", ".join(differ))
            return None
        if day_obj["invalid"]:
            log("%s: %d row(s) left out of the chain, ids %s" % (day, day_obj["invalid"], json.dumps(invalid)))
        prev_day = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
        prev_obj = self.read_day(prev_day) if os.path.exists(self.path("day-%s.json" % prev_day)) else None
        if prev_obj is not None:
            sealed_rows = prev_obj["count"] + prev_obj["invalid"]
            if answer["previous_day_rows"] > sealed_rows:
                extra = answer["previous_day_rows"] - sealed_rows
                self.error("late_receipts", prev_day, "%d row(s) of %s arrived after its seal" % (extra, prev_day))
                st = self.day_state(prev_day)
                st["late_receipts"] = max(st.get("late_receipts", 0), extra)
        # Publish: the receipts file first (replaceable), then the day file (create-only): its existence marks D.
        # A day sealed late is trimmed before its first write (receipts_trimmed explains the "dropped" count).
        name = "receipts-%s.json" % day
        dropped = False
        if rf["receipts"]:
            dropped, trimmed = trim_receipts(rf, self.cutoff_ms())
            if trimmed is not None:
                replace_file(self.data, name, json_bytes(trimmed))
            elif os.path.exists(self.path(name)):
                os.unlink(self.path(name))
        elif os.path.exists(self.path(name)):
            self.remove_receipts(name, "the day has no receipts", early=True)
        day_bytes = text.encode("utf-8")
        ended = datetime.fromisoformat(day).replace(tzinfo=timezone.utc) + timedelta(days=1)
        st = self.day_state(day)
        # Write-ahead: the state holds the day file's SHA-256 (the tripwire's reference) and "pending" before the
        # link, so a run that stops right after the link still has the reference, and the next run journals "sealed".
        st.update(sealed=iso_z(self.now), late=self.now - ended > LATE_AFTER,
                  digest=hashlib.sha256(day_bytes).hexdigest(), intact=True, pending="sealed")
        st.setdefault("anchor", dict(NO_ANCHOR))
        self.save_state()
        result = create_file(self.data, "day-%s.json" % day, day_bytes)
        if result == "different":
            for key in ("pending", "sealed", "late"):
                st.pop(key, None)
            self.day_changed(day, "a day file the job did not link is already there")
            self.error("cross_check", day, "a different day file is already there")
            self.save_state()
            return None
        st.pop("pending")
        self.state["last_sealed"] = {"date": day, "root": day_obj["root"]}
        if result == "created":
            self.journal("sealed", day)
        if dropped:
            self.trimmed(day)
        self.save_state()
        log("%s sealed: %d receipt(s), %d invalid, root %s%s" % (day, day_obj["count"], day_obj["invalid"],
                                                               day_obj["root"], ", late" if st["late"] else ""))
        return day_obj["root"]

    # -- 3. stamp
    def run_ots(self, ots_args, timeout, env=None):
        """Runs the ots client, killed after timeout seconds: (exit code or None when killed, last output line)."""
        cmd = self.ots_cmd + ["--cache", self.cache] + ots_args
        os.makedirs(self.cache, mode=0o700, exist_ok=True)
        try:
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    cwd=self.work, start_new_session=(os.name == "posix"), env=env)
        except OSError as exc:
            return None, "cannot start ots: %s" % exc
        try:
            out, _ = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            if os.name == "posix":
                import signal

                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
            proc.kill()
            proc.communicate()
            return None, "killed after %d s" % timeout
        lines = out.decode("utf-8", "replace").strip().splitlines()
        return proc.returncode, (lines[-1][:200] if lines else "")

    def stamp(self):
        days = self.day_dates()
        if self.sample is not None:
            days = days[-1:]  # the sample stamps only its newest day on the public calendars
        for day in days:
            if os.path.exists(self.path("day-%s.json.ots" % day)):
                continue
            st = self.day_state(day)
            if st.get("intact", True) is not True or not st.get("digest") or st.get("pending"):
                continue  # a day file that changed outside the job, or one the tripwire has not vouched for
            if st.get("ots_sha"):
                continue  # its published .ots is gone: data_missing until a person acts, never a silent new stamp
            if not self.stamp_one(day):
                return  # the calendars are likely down: the rest waits for the next hour

    def stamp_one(self, day):
        day_bytes = read_bytes(self.path("day-%s.json" % day))
        st = self.day_state(day)
        if hashlib.sha256(day_bytes).hexdigest() != st.get("digest"):
            self.day_changed(day, "its SHA-256 changed during the run")
            return True
        copy = os.path.join(self.work, "day-%s.json" % day)
        out = copy + ".ots"
        for p in (copy, out):
            if os.path.exists(p):
                os.unlink(p)
        with open(copy, "wb") as f:
            f.write(day_bytes)
        code, last = self.run_ots(["stamp", "-m", "2", "--timeout", "10", copy], self.args.stamp_timeout)
        if code != 0 or not os.path.exists(out):
            self.error("stamp_failed", day, "ots stamp: %s (%s)" % ("exit %s" % code if code is not None else "killed",
                                                                    last))
            return False
        ots = read_bytes(out)
        if not ots_ok(ots, day_bytes):
            self.error("stamp_failed", day, "the new .ots is not for this day file")
            return False
        # The bytes just checked are published like every other file (temporary file, fsync, create-only link,
        # fsync of the folder): the client's own output is never synced, and a crash could leave an empty .ots.
        # Write-ahead, as for the day file: the .ots's SHA-256, its anchor and "pending" are on record before the link.
        name = "day-%s.json.ots" % day
        replaced = bool(st.get("ots_broken"))
        code = "ots_replaced" if replaced else "stamped"
        st.update(ots_sha=hashlib.sha256(ots).hexdigest(), pending=code,
                  anchor=dict(NO_ANCHOR, state="pending", stamped=iso_z(self.now)))
        self.save_state()
        if create_file(self.data, name, ots) == "different":
            # Under the lock, after the check above: not the job's file, whatever it holds. It is left as it is.
            for key in ("pending", "ots_sha"):
                st.pop(key, None)
            st["anchor"] = dict(NO_ANCHOR)
            self.day_changed(day, "a .ots the job did not publish appeared")
            self.save_state()
            return True
        st.pop("pending")
        st.pop("ots_broken", None)
        self.journal(code, day)
        self.save_state()
        log("%s %s" % (day, "stamped again (the old .ots did not parse)" if replaced else "stamped"))
        return True

    # -- 4. upgrade and the explorer check
    def upgrade(self):
        """The days least recently tried go first, and no day is started once --upgrade-budget seconds are spent:
        days that keep running into their timeouts can then neither make the run outlast the cron line's timeout nor
        keep the other days from their turn."""
        started = time.monotonic()
        days = [d for d in self.day_dates() if os.path.exists(self.path("day-%s.json.ots" % d))]
        days.sort(key=lambda d: self.day_state(d).get("upgrade_tried") or "")  # stable: oldest day first on a tie
        for day in days:
            if time.monotonic() - started >= self.args.upgrade_budget:
                log("upgrade budget of %g s spent; %s and the days after it wait for the next run"
                    % (self.args.upgrade_budget, day))
                return
            # One day's trouble (a calendar's or an explorer's odd answer) leaves the other days' upgrades alone.
            self.step("upgrade %s" % day, lambda: self.upgrade_day(day), day)

    def upgrade_day(self, day):
        final = self.path("day-%s.json.ots" % day)
        if not os.path.exists(final):
            return
        st = self.day_state(day)
        if st.get("intact", True) is not True or not st.get("ots_sha"):
            return  # changed outside the job, or a .ots the tripwire has not vouched for: never rewritten
        anchor = st.get("anchor") or dict(NO_ANCHOR, state="pending")
        if anchor["state"] == "none":
            anchor["state"] = "pending"  # a .ots linked by the job before this version recorded its anchor first
        st["anchor"] = anchor
        if anchor["state"] == "bitcoin" and anchor["checked"]:
            return
        st["upgrade_tried"] = iso_z(self.now)
        day_bytes = read_bytes(self.path("day-%s.json" % day))
        if anchor["state"] in ("pending", "mismatch"):
            # A mismatch day asks every calendar again: another one's attestation may confirm it (OTS_PATCH).
            self.upgrade_one(day, final, day_bytes, ask_all=anchor["state"] == "mismatch")
        if not OTS_LIB:
            if not self.no_ots_lib_logged:
                log("the opentimestamps library is not importable: Bitcoin attestations are not read")
                self.no_ots_lib_logged = True
            return
        found = bitcoin_attestations(read_bytes(final))
        if not found:
            return
        if anchor["block"] is None:
            # Recorded with the event, before any explorer is asked: if that raises, the next run does not journal
            # "anchored" again.
            anchor.update({"state": "bitcoin", "block": found[0][0], "block_time": None, "checked": False})
            self.journal("anchored", day)
            log("%s: Bitcoin attestation(s), block(s) %s" % (day, ", ".join(str(h) for h, _ in found)))
        self.judge(day, anchor, found)

    def judge(self, day, anchor, found):
        """Checks the Bitcoin attestations lowest first and takes the first one an explorer confirms, as ots verify
        does. 'mismatch' only when the explorers contradict every one of them; a mismatch is checked again every
        run, and only a confirmation clears it, never an outage."""
        was = anchor["state"]
        for height, merkle in found:
            verdict, block_time = self.check_explorers(day, height, merkle)
            if verdict == "agree":
                anchor.update({"state": "bitcoin", "block": height, "block_time": block_time, "checked": True})
                self.journal("checked", day)
                # A mismatch reported earlier in this run (standing_alerts) is over.
                self.errors = [e for e in self.errors if e != ("anchor_mismatch", day)]
                return
            if verdict is None:  # no explorer answered for this block: nothing is decided this hour
                if was != "mismatch":
                    anchor.update({"state": "bitcoin", "block": height, "block_time": None, "checked": False})
                return
        anchor.update({"state": "mismatch", "block": found[0][0], "block_time": None, "checked": False})
        if was != "mismatch":
            self.journal("mismatch", day)
        self.error("anchor_mismatch", day, "the explorers contradict every Bitcoin attestation (block(s) %s)"
                   % ", ".join(str(h) for h, _ in found))

    def upgrade_one(self, day, final, day_bytes, ask_all=False):
        copy = os.path.join(self.work, "day-%s.json.ots" % day)
        for p in (copy, copy + ".bak", os.path.join(self.work, "day-%s.json" % day)):
            if os.path.exists(p):
                os.unlink(p)
        shutil.copyfile(final, copy)
        shutil.copyfile(self.path("day-%s.json" % day), os.path.join(self.work, "day-%s.json" % day))
        old = read_bytes(final)
        env = dict(os.environ, **{ASK_ALL_ENV: "1"}) if ask_all else None
        code, last = self.run_ots(["upgrade", copy], self.args.upgrade_timeout, env)
        if os.path.exists(copy + ".bak"):
            os.unlink(copy + ".bak")
        if code is None:
            log("%s: ots upgrade %s; next run" % (day, last))
        if not os.path.exists(copy):
            return
        new = read_bytes(copy)
        if new == old:
            return
        if not ots_ok(new, day_bytes):
            log("%s: ots upgrade wrote a file that does not check out; kept the old one" % day)
            return
        # The new SHA-256 is on record as "ots_next" before the rename, so the tripwire accepts either file after a
        # crash in between, and as the reference once the rename is done.
        st = self.day_state(day)
        st["ots_next"] = hashlib.sha256(new).hexdigest()
        self.save_state()
        replace_file(self.data, os.path.basename(final), new)  # temporary file, fsync, rename, fsync of the folder
        st["ots_sha"] = st.pop("ots_next")
        self.save_state()
        log("%s: .ots upgraded" % day)

    def http_get(self, url, limit):
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
        try:
            with NO_PROXY.open(req, timeout=self.args.explorer_timeout) as resp:
                if resp.status != 200:
                    raise ValueError("HTTP %d" % resp.status)
                data = resp.read(limit + 1)
        except urllib.error.HTTPError as exc:
            exc.close()
            raise ValueError("HTTP %d" % exc.code) from None
        if len(data) > limit:
            raise ValueError("answer too large")
        return data

    def check_explorers(self, day, height, merkle):
        """One attestation's block on the explorers: ("agree", block_time) when one confirms the Merkle root and none
        disagrees, ("disagree", None) when one has another merkle_root, (None, None) when none answered. Only a parsed
        block with another merkle_root counts as a disagreement; a timeout, an error status or an unparsable answer
        is no answer."""
        agree = disagree = 0
        block_time = None
        for base in self.explorers:
            try:
                block_hash = self.http_get("%s/api/block-height/%d" % (base, height), 200).decode("ascii").strip()
                if not HEX64_RE.fullmatch(block_hash):
                    raise ValueError("not a block hash")
                block = strict_json(self.http_get("%s/api/block/%s" % (base, block_hash), 100000))
                if (type(block) is not dict or block.get("id") != block_hash or block.get("height") != height
                        or type(block.get("merkle_root")) is not str):
                    raise ValueError("not the block asked for")
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, UnicodeError) as exc:
                log("%s: explorer %s gave no answer (%s)" % (day, base, exc))
                continue
            if block["merkle_root"] == merkle:
                agree += 1
                block_time = block_time_of(block.get("timestamp")) or block_time
            else:
                disagree += 1
                log("%s: explorer %s has merkle_root %s for block %d, the .ots says %s" % (
                    day, base, block["merkle_root"], height, merkle))
        if disagree:
            log("%s: block %d contradicted by %d explorer(s)" % (day, height, disagree))
            return "disagree", None
        if agree:
            log("%s: block %d confirmed by %d explorer(s)" % (day, height, agree))
            return "agree", block_time
        return None, None

    # -- 5. trim
    def cutoff_ms(self):
        return int(self.now.timestamp() * 1000) - KEEP_HOURS * 3600 * 1000

    def trimmed(self, day):
        if day not in self.trimmed_days and parse_date(day) is not None:
            self.trimmed_days.add(day)
            self.journal("receipts_trimmed", day)

    def trim(self):
        """Drops the receipts past 168 hours from every receipts file (4.6). A file that cannot be read, trimmed or
        rewritten goes, and one file's trouble never stops the others: no receipt may stay public past 168 hours."""
        cutoff = self.cutoff_ms()
        for name in sorted(os.listdir(self.data)):
            m = RECEIPTS_FILE_RE.fullmatch(name)
            if not m:
                continue
            try:
                rf = strict_json(read_bytes(self.path(name)))
                changed, out = trim_receipts(rf, cutoff)
                data = json_bytes(out) if changed and out is not None else None
            except Exception as exc:  # any shape a file could have: it cannot be trimmed, so it goes
                self.remove_receipts(name, "unreadable (%s)" % exc, early=True)
                continue
            if out is None and changed:
                if self.remove_receipts(name, "every receipt is older than %d hours" % KEEP_HOURS):
                    self.trimmed(m.group(1))
            elif out is None:
                self.remove_receipts(name, "it holds no receipts", early=True)
            elif changed:
                try:
                    replace_file(self.data, name, data)
                except OSError as exc:
                    self.remove_receipts(name, "could not be rewritten (%s)" % exc, early=True)
                    continue
                self.trimmed(m.group(1))
                log("%s: %d receipt(s) dropped in all" % (name, out["dropped"]))

    def remove_receipts(self, name, why, early=False):
        """Removes a receipts file; True when it went. early: for any reason other than age, so some of its receipts
        are younger than 168 hours. The page could not tell that from a trim by age, so it is journaled
        (receipts_removed) and reported (write_failed)."""
        day = RECEIPTS_FILE_RE.fullmatch(name).group(1)
        try:
            os.unlink(self.path(name))
        except FileNotFoundError:
            return False
        except OSError as exc:
            self.error("write_failed", day, "%s could not be removed (%s)" % (name, exc))
            return False
        log("%s removed: %s" % (name, why))
        if early:
            if parse_date(day) is not None:
                self.journal("receipts_removed", day)
            self.error("write_failed", day, "%s removed before its receipts were %d hours old" % (name, KEEP_HOURS))
        return True

    # -- 6. index
    def build_index(self):
        """The days: every day file there, and every day the state says the job published (a day file that is gone
        keeps its entry). With anchors.json unreadable nothing is invented: what the previous index said stands, and
        a day it did not list is not called intact. A day not intact, or whose file is gone or unreadable, shows the
        day object the job last published for it (the previous index's), so the page can still mark it."""
        present = set(self.day_dates())
        if self.state is not None:
            known = {d for d, st in self.state["days"].items()
                     if type(st) is dict and st.get("sealed") and not st.get("pending") and parse_date(d) is not None}
        else:
            known = set(self.old_days)
        days = []
        for day in sorted(present | known):
            obj = None
            if day in present:
                try:
                    obj = strict_json(read_bytes(self.path("day-%s.json" % day)))
                except (OSError, ValueError):
                    obj = None
            old = self.old_days.get(day)
            if self.state is not None:
                st = self.state["days"].get(day)
                st = st if type(st) is dict else {}
                intact = st.get("intact", True) is True
            else:
                st = {k: old[k] for k in ("sealed", "late", "anchor", "late_receipts") if old and k in old}
                intact = bool(old) and old.get("intact") is True
            if type(obj) is not dict:
                obj, intact = None, False
            if not intact:
                if old and not validate_day(old.get("day"), day):
                    obj = old["day"]
                elif obj is None or validate_day(obj, day):
                    log("day-%s.json: unreadable and in no earlier index; left out of the index" % day)
                    continue
            has_ots = os.path.exists(self.path("day-%s.json.ots" % day))
            anchor = st.get("anchor")
            if type(anchor) is not dict or sorted(anchor) != sorted(NO_ANCHOR):
                anchor = dict(NO_ANCHOR, state="pending" if has_ots else "none")
            entry = {
                "day": obj,
                "sealed": st.get("sealed"),
                "late": bool(st.get("late", False)),
                "intact": intact,
                "files": {
                    "day": "day-%s.json" % day,
                    "ots": "day-%s.json.ots" % day if has_ots else None,
                    "receipts": "receipts-%s.json" % day if os.path.exists(self.path("receipts-%s.json" % day))
                    else None,
                },
                "anchor": anchor,
            }
            if type(st.get("late_receipts")) is int and st["late_receipts"] > 0:
                entry["late_receipts"] = st["late_receipts"]
            days.append(entry)
        # Only events written somewhere: an event whose save failed is not shown (the next run journals it again or
        # it never happened). While journal.jsonl cannot be read, the previous log stays, with this run's events
        # (kept in journal.pending.jsonl) after it.
        saved = self.events[:len(self.events) - self.unsaved]
        events = saved if self.journal_ok else self.old_log + saved
        return {"v": 1, "updated": iso_z(self.now), "sample": self.sample is not None, "keep_days": KEEP_DAYS,
                "last_error": self.last_error(), "days": days,
                "log": [dict(e) for e in events[-INDEX_LOG:]]}

    def write_index(self):
        index = self.build_index()
        try:
            old = strict_json(read_bytes(self.path("index.json")))
            old.pop("updated", None)
        except (OSError, ValueError, AttributeError):
            old = None
        if old == {k: v for k, v in index.items() if k != "updated"}:
            return
        replace_file(self.data, "index.json", (json.dumps(index, ensure_ascii=False, indent=1) + "\n").encode())


# ---------------------------------------------------------------------------------------------------------------
# --check: the same checks as /overeni, offline, on a data folder.


def check_folder(folder):
    problems = []
    names = os.listdir(folder)
    days = sorted(m.group(1) for m in (DAY_FILE_RE.fullmatch(n) for n in names) if m)
    objs = {}
    prev = None
    for day in days:
        try:
            text = read_bytes(os.path.join(folder, "day-%s.json" % day)).decode("utf-8")
            obj = strict_json(text)
        except (OSError, ValueError) as exc:
            problems.append("day-%s.json: unreadable (%s)" % (day, exc))
            prev = None
            continue
        bad = validate_day(obj, day)
        if not bad and day_file_text(obj) != text:
            bad.append("not canonical")
        if prev is None and not objs and obj.get("prev_root") != ZERO:
            bad.append("the first day's prev_root is not zeros")
        if prev is not None:
            if obj.get("prev_root") != prev["root"]:
                bad.append("prev_root is not the root of %s" % prev["date"])
            if parse_date(day) != parse_date(prev["date"]) + timedelta(days=1):
                bad.append("gap after %s" % prev["date"])
        ots_path = os.path.join(folder, "day-%s.json.ots" % day)
        if os.path.exists(ots_path) and not ots_ok(read_bytes(ots_path), text.encode("utf-8")):
            bad.append(".ots is not for this file")
        for b in bad:
            problems.append("day-%s.json: %s" % (day, b))
        objs[day] = obj
        prev = obj
    for name in sorted(names):
        m = RECEIPTS_FILE_RE.fullmatch(name)
        if not m:
            continue
        day = m.group(1)
        if day not in objs:
            problems.append("%s: no day file" % name)
            continue
        try:
            rf = strict_json(read_bytes(os.path.join(folder, name)))
        except (OSError, ValueError) as exc:
            problems.append("%s: unreadable (%s)" % (name, exc))
            continue
        for b in check_receipts_file(objs[day], rf):
            problems.append("%s: %s" % (name, b))
    index_path = os.path.join(folder, "index.json")
    if os.path.exists(index_path):
        try:
            index = strict_json(read_bytes(index_path))
            listed = [e["day"]["date"] for e in index["days"]]
            if listed != sorted(objs):
                problems.append("index.json: lists %s, the folder has %s" % (listed, sorted(objs)))
            for e in index["days"]:
                d = e["day"].get("date")
                if d in objs and not same_canonical(e["day"], objs[d]):
                    problems.append("index.json: %s differs from its day file" % d)
                for kind, fname in e["files"].items():
                    if fname is not None and not os.path.exists(os.path.join(folder, fname)):
                        problems.append("index.json: %s lists %s, which is missing" % (d, fname))
                if e.get("intact", True) is not True:
                    problems.append("index.json: the server marks %s as changed outside the job (intact false)" % d)
            log_ = index.get("log", [])
            if (type(log_) is not list or len(log_) > INDEX_LOG or not all(valid_event(x) for x in log_)
                    or [x["at"] for x in log_] != sorted(x["at"] for x in log_)):
                problems.append("index.json: log is not at most %d journal events, oldest first" % INDEX_LOG)
        except (OSError, ValueError, KeyError, TypeError) as exc:
            problems.append("index.json: unreadable (%s)" % exc)
    for p in problems:
        print("demo-seal --check: %s" % p)
    print("demo-seal --check: %d day(s), %s" % (len(days), "no problems" if not problems else
                                                "%d problem(s)" % len(problems)))
    return 1 if problems else 0


# ---------------------------------------------------------------------------------------------------------------


def parse_args(argv):
    p = argparse.ArgumentParser(prog="demo-seal", description="Seal, anchor and publish the demo's decision receipts.")
    p.add_argument("--n8n", default=DEFAULT_WEBHOOK, help="the seal webhook (default %(default)s)")
    p.add_argument("--data", default=DEFAULT_DATA, help="the published folder (default %(default)s)")
    p.add_argument("--state", default=DEFAULT_STATE, help="lock, work folder, anchors.json (default %(default)s)")
    p.add_argument("--genesis", help="the first day to seal when there is no day file yet (default: yesterday UTC)")
    p.add_argument("--wait-lock", type=int, default=0, metavar="SECONDS",
                   help="wait this long for a running job instead of exiting (the deploy uses 600)")
    p.add_argument("--no-stamp", action="store_true", help="seal, trim and index only; no OpenTimestamps")
    p.add_argument("--ots", help="the ots client to run (default: otsclient in this Python); a .py runs with it")
    p.add_argument("--explorers", default=DEFAULT_EXPLORERS, help="Esplora explorers (default %(default)s)")
    p.add_argument("--check", metavar="DIR", help="verify a data folder offline and exit")
    p.add_argument("--sample", metavar="DIR", help="build sample data in DIR/data (state in DIR/state)")
    p.add_argument("--now", help="the clock, YYYY-MM-DDTHH:MM:SSZ (tests only)")
    p.add_argument("--webhook-timeout", type=float, default=120, help=argparse.SUPPRESS)
    p.add_argument("--stamp-timeout", type=float, default=60, help=argparse.SUPPRESS)
    p.add_argument("--upgrade-timeout", type=float, default=120, help=argparse.SUPPRESS)
    p.add_argument("--upgrade-budget", type=float, default=600, help=argparse.SUPPRESS)
    p.add_argument("--explorer-timeout", type=float, default=15, help=argparse.SUPPRESS)
    args = p.parse_args(argv)
    if args.genesis is not None and parse_date(args.genesis) is None:
        p.error("--genesis must be YYYY-MM-DD")
    if args.now is not None:
        if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", args.now, re.ASCII):
            p.error("--now must be YYYY-MM-DDTHH:MM:SSZ")
        args.now = datetime.strptime(args.now, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    return args


def clear_sample(data, state):
    """Removes an earlier sample's files (only the names demo-seal writes)."""
    for folder in (data, state):
        if not os.path.isdir(folder):
            continue
        for name in os.listdir(folder):
            if (DAY_FILE_RE.fullmatch(name) or RECEIPTS_FILE_RE.fullmatch(name) or name == "index.json"
                    or re.fullmatch(r"day-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json\.ots", name) or name == "anchors.json"
                    or name in (JOURNAL_NAME, PENDING_NAME) or name.startswith(JOURNAL_NAME + ".bad-")
                    or name.startswith(".tmp-")):
                os.unlink(os.path.join(folder, name))
        shutil.rmtree(os.path.join(folder, "broken"), ignore_errors=True)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.check:
        return check_folder(args.check)
    os.umask(0o022)
    if args.sample:
        args.data = os.path.join(args.sample, "data")
        args.state = os.path.join(args.sample, "state")
        clear_sample(args.data, args.state)
        run = Run(args)
        newest = run.newest_finished()
        days = [(newest - timedelta(days=k)).isoformat() for k in (2, 1, 0)]
        run.sample = sample_rows(days)
        args.genesis = days[0]
        return run.main()
    return Run(args).main()


if __name__ == "__main__":
    sys.exit(main())
