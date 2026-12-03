# Tests of demo-seal (DESIGN-RECEIPTS.md, section 17), standard library only:
#   python -X utf8 -m unittest discover -s server/overeni/tests
# A fake n8n, fake explorers and fake calendars run on 127.0.0.1 in threads; a fake ots client is a small Python
# script. Nothing reaches the public calendars or explorers. The tests that read Bitcoin attestations need the
# opentimestamps library and are skipped without it (run them with the venv: .venv-ots/Scripts/python.exe on
# Windows, /opt/demo-ots/current/bin/python on the server). deploy.sh sets DEMO_SEAL_REQUIRE_OTS=1, which turns a
# missing library into a failure.
import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "demo-seal.py")
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
VECTORS = os.path.join(ROOT, "test", "fixtures", "receipts", "vectors.json")
FIXTURE = os.path.join(HERE, "fixtures", "data")

spec = importlib.util.spec_from_file_location("demo_seal", SCRIPT)
ds = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ds)

P = ds.sha256_hex("example prompt")
W = ds.sha256_hex("example build")
ZERO = ds.ZERO
POSIX = os.name == "posix"
OTS_HEAD = len(ds.OTS_MAGIC) + 2 + 32  # magic, version 1, the SHA-256 op and the file digest
# On Windows python-bitcoinlib finds no OpenSSL and the client fails at import (tests/ots_windows.py explains it). The
# real-client tests put this first, then demo-seal's own script, so the patch and the client run as on the server.
WIN_FIX = r'''
import ctypes.util, glob, os, sys
_find = ctypes.util.find_library
def _find_library(name):
    found = _find(name)
    if found is None and name in ("ssl", "libeay32", "crypto"):
        dlls = sorted(glob.glob(os.path.join(sys.base_prefix, "DLLs", "libcrypto-*.dll")))
        if dlls:
            return dlls[-1]
    return found
ctypes.util.find_library = _find_library
''' if os.name == "nt" else ""


def varuint(n):
    out = b""
    while True:
        b = n & 0x7F
        n >>= 7
        if not n:
            return out + bytes([b])
        out += bytes([b | 0x80])


def varbytes(b):
    return varuint(len(b)) + b


def pending_att(uri="https://fake.example"):
    return b"\x00" + bytes.fromhex("83dfe30d2ef90c8e") + varbytes(varbytes(uri.encode()))


def bitcoin_att(height):
    return b"\x00" + bytes.fromhex("0588960d73d71901") + varbytes(varuint(height))


def ots_file(digest, *items):
    """A .ots by hand: the header, then the items on the file digest (all but the last behind a 0xff fork)."""
    return ds.OTS_MAGIC + b"\x01\x08" + digest + b"".join(b"\xff" + i for i in items[:-1]) + items[-1]


def row(n, created, **cols):
    out = {"id": n, "createdAt": created, "updatedAt": created, "v": 1, "path": "claude", "reason": "",
           "model": "claude-haiku-5-5", "fallback": False, "category": "poptavka", "priority": "stredni", "checks": "",
           "ares_found": True, "prompt": P, "workflow": W}
    out.update(cols)
    return out


# ---------------------------------------------------------------------------------------------------------------
# Fakes


class FakeN8n:
    """The seal webhook. rows: {date: [rows read for that date, D - 1 included]}; override: {date: (status, body)}
    or "stall". Answers like src/logic/seal.js (through demo-seal's own seal_answer, which the vectors pin)."""

    def __init__(self, rows=None):
        self.rows = rows or {}
        self.override = {}
        self.calls = []
        self.tamper = None  # function(answer) -> answer, to fake a wrong n8n
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.calls.append(body)
                day = body["date"]
                if fake.override.get(day) == "stall":
                    time.sleep(3)
                    return
                if day in fake.override:
                    status, payload = fake.override[day]
                else:
                    prev = (ds.parse_date(day) - ds.timedelta(days=1)).isoformat()
                    status, payload = ds.seal_answer(day, body["prev_root"], fake.rows.get(prev, []) + fake.rows.get(day, []))
                    if fake.tamper:
                        payload = fake.tamper(payload)
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.server.handle_error = lambda request, address: None
        self.url = "http://127.0.0.1:%d/webhook/pecet-dne" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FakeExplorer:
    """An Esplora explorer: mode "agree", "disagree", "error" or "slow"; timestamp is the block's "timestamp". blocks,
    {height: the merkle_root it answers}, replaces merkle and height; mode then only matters for "error" and "slow".
    blocks can be changed between runs."""

    def __init__(self, merkle=None, height=None, mode="agree", timestamp=1762319564, blocks=None):
        self.mode = mode
        self.hits = 0
        self.blocks = blocks if blocks is not None else {height: merkle if mode == "agree" else "cd" * 32}
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                fake.hits += 1
                if fake.mode == "slow":
                    time.sleep(3)
                if fake.mode == "error":
                    self.send_response(503)
                    self.end_headers()
                    return
                data = None
                for h, root in fake.blocks.items():
                    block_hash = hashlib.sha256(b"block %d" % h).hexdigest()
                    if self.path == "/api/block-height/%d" % h:
                        data = block_hash.encode()
                    elif self.path == "/api/block/" + block_hash:
                        data = json.dumps({"id": block_hash, "height": h, "merkle_root": root,
                                           "timestamp": timestamp}).encode()
                if data is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.server.handle_error = lambda request, address: None  # "slow": the client has given up by then
        self.url = "http://127.0.0.1:%d" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FakeCalendar:
    """An OpenTimestamps calendar's GET /timestamp/<commitment>: mode "stall" (accepts and never answers in time),
    "garbage" (200 with bytes that are no timestamp), "missing" (404) or "bitcoin" (a SHA-256 op, then a Bitcoin
    attestation at height: like a real answer, a path of ops, so the client's merge does not change the set of
    attestations it is walking)."""

    def __init__(self, mode, height=921034):
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if mode == "stall":
                    time.sleep(30)
                    return
                if mode == "missing":
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                data = b"\x99\x99\x99" if mode == "garbage" else b"\x08" + bitcoin_att(height)
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.server.handle_error = lambda request, address: None
        self.url = "http://127.0.0.1:%d" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        fake.mode = mode

    def close(self):
        self.server.shutdown()
        self.server.server_close()


FAKE_OTS = r'''
# A stand-in for the ots client: FAKE_OTS_MODE=ok|sleep|fail|bitcoin. Writes real .ots structures by hand. In
# "bitcoin" mode an upgrade adds a Bitcoin attestation for each height in FAKE_OTS_HEIGHTS (default 921034). Like
# 0.7.2, an upgrade of a file that already holds a Bitcoin attestation asks nothing and changes nothing, unless
# DEMO_SEAL_ASK_ALL=1 (demo-seal's patch for a mismatch day).
import hashlib, os, sys, time
MAGIC = b"\x00OpenTimestamps\x00\x00Proof\x00\xbf\x89\xe2\xe8\x84\xe8\x92\x94"
def varuint(n):
    out = b""
    while True:
        b = n & 0x7f
        n >>= 7
        if n:
            out += bytes([b | 0x80])
        else:
            return out + bytes([b])
def varbytes(b):
    return varuint(len(b)) + b
def pending(uri=b"https://fake.example"):
    return b"\x00" + bytes.fromhex("83dfe30d2ef90c8e") + varbytes(varbytes(uri))
def bitcoin(height):
    return b"\x00" + bytes.fromhex("0588960d73d71901") + varbytes(varuint(height))
mode = os.environ.get("FAKE_OTS_MODE", "ok")
args = sys.argv[1:]
cmd = [a for a in args if a in ("stamp", "upgrade")][0]
path = args[-1]
if mode == "sleep":
    time.sleep(30)
if mode == "fail":
    print("Failed to create timestamp: need at least 2 attestations but received 0")
    sys.exit(1)
if cmd == "stamp":
    digest = hashlib.sha256(open(path, "rb").read()).digest()
    with open(path + ".ots", "xb") as f:
        f.write(MAGIC + b"\x01\x08" + digest + pending())
    sys.exit(0)
data = open(path, "rb").read()
digest = data[len(MAGIC) + 2:len(MAGIC) + 34]
if bytes.fromhex("0588960d73d71901") in data and os.environ.get("DEMO_SEAL_ASK_ALL") != "1":
    print("Success! Timestamp complete")
    sys.exit(0)
if mode == "bitcoin":
    items = [pending()] + [bitcoin(int(h)) for h in os.environ.get("FAKE_OTS_HEIGHTS", "921034").split(",")]
    os.rename(path, path + ".bak")
    with open(path, "xb") as f:
        f.write(MAGIC + b"\x01\x08" + digest + b"".join(b"\xff" + i for i in items[:-1]) + items[-1])
    sys.exit(0)
print("Failed! Timestamp not complete")
sys.exit(1)
'''


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seal-test-")
        self.data = os.path.join(self.tmp, "data")
        self.state = os.path.join(self.tmp, "state")
        self.ots = os.path.join(self.tmp, "fake_ots.py")
        with open(self.ots, "w", encoding="utf-8") as f:
            f.write(FAKE_OTS)
        self.fakes = []
        os.environ.pop("FAKE_OTS_MODE", None)
        os.environ.pop("FAKE_OTS_HEIGHTS", None)

    def tearDown(self):
        for f in self.fakes:
            f.close()
        os.environ.pop("FAKE_OTS_MODE", None)
        os.environ.pop("FAKE_OTS_HEIGHTS", None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def n8n(self, rows=None):
        fake = FakeN8n(rows)
        self.fakes.append(fake)
        return fake

    def run_seal(self, url, now, *extra, stamp=False):
        args = ["--n8n", url, "--data", self.data, "--state", self.state, "--now", now, "--webhook-timeout", "1",
                "--explorers", "http://127.0.0.1:9"]
        args += ["--ots", self.ots, "--stamp-timeout", "2", "--upgrade-timeout", "2"] if stamp else ["--no-stamp"]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = ds.main(args + list(extra))
        self.log = out.getvalue()
        return code

    def files(self):
        return sorted(os.listdir(self.data)) if os.path.isdir(self.data) else []

    def read(self, name):
        with open(os.path.join(self.data, name), "rb") as f:
            return f.read()

    def write(self, name, data):
        with open(os.path.join(self.data, name), "wb") as f:
            f.write(data)

    def index(self):
        """index.json, checked against the shape the page relies on (4.7): its keys, each day's intact, and a log of
        at most 100 events, oldest first, each exactly {at, code, date} with a code from the fixed set."""
        index = json.loads(self.read("index.json"))
        self.assertEqual(sorted(index), ["days", "keep_days", "last_error", "log", "sample", "updated", "v"])
        for entry in index["days"]:
            self.assertEqual(sorted(set(entry) - {"late_receipts"}),
                             ["anchor", "day", "files", "intact", "late", "sealed"])
            self.assertIs(type(entry["intact"]), bool)
            self.assertEqual(sorted(entry["anchor"]), ["block", "block_time", "checked", "stamped", "state"])
        log = index["log"]
        self.assertLessEqual(len(log), ds.INDEX_LOG)
        for e in log:
            self.assertEqual(sorted(e), ["at", "code", "date"], e)
            self.assertIn(e["code"], ds.JOURNAL_CODES)
            self.assertRegex(e["at"], r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")
            self.assertIsNotNone(ds.parse_date(e["date"]))
        self.assertEqual([e["at"] for e in log], sorted(e["at"] for e in log))
        return index

    def events(self):
        """The index's log as (code, date) pairs."""
        return [(e["code"], e["date"]) for e in self.index()["log"]]

    def journal_lines(self):
        with open(os.path.join(self.state, ds.JOURNAL_NAME), encoding="utf-8") as f:
            return [json.loads(line) for line in f.read().splitlines()]

    def check(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = ds.check_folder(self.data)
        self.assertEqual(code, 0, out.getvalue())
        return code

    def anchors(self):
        with open(os.path.join(self.state, "anchors.json"), encoding="utf-8") as f:
            return json.load(f)

    def set_anchors(self, state):
        with open(os.path.join(self.state, "anchors.json"), "w", encoding="utf-8") as f:
            json.dump(state, f)


# ---------------------------------------------------------------------------------------------------------------
# The data contract


class Contract(unittest.TestCase):
    def test_design_vectors(self):
        rows = [row(42, "2026-11-04T17:40:55.007Z", path="rules", reason="daily_cap", model="", prompt="",
                    category="spam", priority="nizka", checks="ico_missing", ares_found=False),
                row(41, "2026-11-04T09:12:03.512Z")]
        day, text, rf, invalid = ds.seal_day("2026-11-04", ZERO, rows)
        self.assertEqual(ds.canonical(rf["receipts"][0]["receipt"]), '{"ares_found":true,"category":"poptavka","checks":[],"fallback":false,"model":"claude-haiku-5-5","n":41,"path":"claude","priority":"stredni","prompt":"e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f","reason":"","t":"2026-11-04T09:12:03.512Z","v":1,"workflow":"151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"}')
        self.assertEqual([e["entry_hash"] for e in rf["receipts"]],
                         ["d3af00bf136cf14609457e65a3a94d6bb339865cab049b184a2e77e3c654f9c3",
                          "57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9"])
        self.assertEqual(day["root"], "053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60")
        self.assertEqual(text, '{"count":2,"date":"2026-11-04","head":"57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9","invalid":0,"paths":{"claude":1,"rules":1},"prev_root":"0000000000000000000000000000000000000000000000000000000000000000","root":"053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60","v":1,"versions":{"prompt":["e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f"],"workflow":["151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"]}}\n')
        day2, _, _, _ = ds.seal_day("2026-11-05", day["root"], [])
        self.assertEqual(day2["root"], "3ddc2d77ff7fec96ee7d8b6c03e931efbb61c1536a264102046934aa84d76fb9")
        # Tamper: receipt 41 with priority vysoka.
        r1 = dict(rf["receipts"][0]["receipt"], priority="vysoka")
        e1 = ds.entry_hash(ZERO, r1)
        e2 = ds.entry_hash(e1, rf["receipts"][1]["receipt"])
        root = ds.day_root(dict({k: v for k, v in day.items() if k != "root"}, head=e2))
        root2 = ds.day_root(dict({k: v for k, v in day2.items() if k != "root"}, prev_root=root, head=root))
        self.assertEqual([e1, e2, root, root2], [
            "3cc8bddf53dd74ce8fcf4112a0233744cd3fe535f0a547f934d07478373a389b",
            "0693f8c9b2181572d76a147ab65ead114ae79fbf7fc5e2c8a38942c3922e48bf",
            "9a7ee795bd8c8038626ac603796d78e487c85c2c81fabef5b24cbe0061d769de",
            "367b73da35493a6a5b7f0dd1915e6c2c6cd0656f6071dd1292989264c123eded"])

    @unittest.skipUnless(os.path.exists(VECTORS), "test/fixtures/receipts/vectors.json not there")
    def test_shared_vectors(self):
        with open(VECTORS, encoding="utf-8") as f:
            v = json.load(f)
        for d in v["days"]:
            status, body = ds.seal_answer(d["date"], d["prev_root"], d["rows"])
            self.assertEqual(status, 200, d["date"])
            self.assertEqual(body["day_file"], d["day_file"], d["date"])
            self.assertEqual(ds.canonical(body["day"]), ds.canonical(d["day"]))
            self.assertEqual(ds.canonical(body["receipts_file"]), ds.canonical(d["receipts_file"]))
            self.assertEqual(body["invalid_ids"], d["invalid_ids"])
            self.assertEqual(body["previous_day_rows"], d["previous_day_rows"])
            self.assertEqual([e["entry_hash"] for e in body["receipts_file"]["receipts"]], d["entry_hashes"])
            # The cross-check path: the 200 body's rows alone give the same bytes.
            again = ds.seal_day(d["date"], d["prev_root"], body["rows"])
            self.assertEqual(again[1], d["day_file"])
        for case in v["trim"]:
            rf = next(d["receipts_file"] for d in v["days"] if d["date"] == case["date"])
            now = ds.t_millis(case["now"])
            changed, out = ds.trim_receipts(rf, now - ds.KEEP_HOURS * 3600 * 1000)
            if case.get("deleted"):
                self.assertIsNone(out)
                continue
            self.assertEqual(out["dropped"], case["dropped"])
            self.assertEqual(out["start_hash"], case["start_hash"])
            self.assertEqual([e["receipt"]["n"] for e in out["receipts"]], case["kept"])
            if "receipts_file" in case:
                self.assertEqual(ds.canonical(out), ds.canonical(case["receipts_file"]))
        for bad in v["reject"]:
            with self.assertRaises(ds.CanonError):
                ds.canonical(bad)
            if isinstance(bad, str):
                with self.assertRaises(ds.CanonError):
                    ds.canonical({bad: 1})
        tamper = v["tamper"]
        d = next(d for d in v["days"] if d["date"] == tamper["date"])
        receipts = [dict(e["receipt"]) for e in d["receipts_file"]["receipts"]]
        for r in receipts:
            if r["n"] == tamper["n"]:
                r[tamper["field"]] = tamper["value"]
        entries, head = ds.chain(d["prev_root"], receipts)
        self.assertEqual([e["entry_hash"] for e in entries], tamper["entry_hashes"])
        self.assertEqual(ds.day_root(dict({k: x for k, x in d["day"].items() if k != "root"}, head=head)), tamper["root"])

    def test_canonical_rejects(self):
        for bad in ["č", '"', "\\", "\n", 1.5, -1, 2**53, None, float("nan"), (1,), {"č": 1}, {1: 1}]:
            with self.assertRaises(ds.CanonError, msg=repr(bad)):
                ds.canonical(bad)
        self.assertEqual(ds.canonical({"b": [True, 0], "a": {"d": "x", "c": 2**53 - 1}}),
                         '{"a":{"c":9007199254740991,"d":"x"},"b":[true,0]}')
        with self.assertRaises(ValueError):
            ds.strict_json('{"a": NaN}')
        with self.assertRaises(ValueError):
            ds.strict_json('{"a": 1, "a": 2}')

    def test_row_rules(self):
        good = row(5, "2026-11-04T10:00:00.000Z")
        ds.row_to_receipt(good)
        bad = [
            dict(good, v=True), dict(good, v=2), dict(good, id=0), dict(good, id="5"), dict(good, id=True),
            dict(good, path="ai"), dict(good, reason="ai_off"), dict(good, model=""), dict(good, model="Claude"),
            dict(good, fallback=None), dict(good, fallback=1), dict(good, category="jine"), dict(good, priority="hi"),
            dict(good, checks="ico_missing,ico_invalid"), dict(good, checks="ico_missing,ico_missing"),
            dict(good, checks="ico_missing, ico_invalid"), dict(good, checks=["ico_missing"]), dict(good, checks="x"),
            dict(good, ares_found="true"), dict(good, prompt=""), dict(good, prompt="E" * 64),
            dict(good, workflow=""), dict(good, workflow=W + "\n"), dict(good, createdAt="2026-02-30T10:00:00.000Z"),
            dict(good, path="rules", model="", reason="", prompt=""),
            dict(good, path="rules", model="", reason="http_600", prompt=P),
            dict(good, path="rules", model="", reason="http_NNN", prompt=P),
            dict(good, path="rules", model="", reason="ai_off", prompt=P),
            dict(good, path="rules", model="", reason="http_401", prompt=""),
            dict(good, path="rules", model="", reason="daily_cap", prompt="", fallback=True),
            dict(good, path="rules", model="claude-haiku-5-5", reason="daily_cap", prompt=""),
            dict(good, category="poptávka"),
        ]
        for b in bad:
            with self.assertRaises(ds.Invalid, msg=json.dumps(b, ensure_ascii=False)):
                ds.row_to_receipt(b)
        rules = dict(good, path="rules", model="", reason="http_529", prompt=P, checks="ico_invalid,message_empty")
        self.assertEqual(ds.row_to_receipt(rules)["checks"], ["ico_invalid", "message_empty"])
        self.assertEqual(ds.row_to_receipt(dict(good, reason=None, checks=None))["reason"], "")
        self.assertEqual(ds.row_to_receipt(dict(good, path="rules", model=None, reason="ai_off", prompt=None))["prompt"], "")
        self.assertEqual(ds.row_to_receipt(dict(good, model="unknown"))["model"], "unknown")

    def test_filter_down(self):
        """The personal-data filter's reason (DESIGN-SHIELD.md 4.6): no request reached Claude, so no prompt version."""
        down = row(42, "2026-11-04T17:40:55.007Z", path="rules", model="", reason="filter_down", prompt="")
        self.assertEqual(ds.row_to_receipt(down)["reason"], "filter_down")
        self.assertEqual(ds.row_to_receipt(dict(down, prompt=None))["prompt"], "")
        for bad, code in ((dict(down, prompt=P), "prompt_rule"),
                          (dict(down, path="claude", model="claude-haiku-5-5", prompt=P), "reason"),
                          (dict(down, reason="filter_down: request_failed"), "reason"),
                          (dict(down, reason="filter_down "), "reason"),
                          (dict(down, fallback=True), "fallback")):
            with self.assertRaises(ds.Invalid, msg=json.dumps(bad)) as caught:
                ds.row_to_receipt(bad)
            self.assertEqual(str(caught.exception), code)
        # A day with an older receipt and a filter_down one chains both; with a prompt version it is left out.
        day, _, receipts_file, invalid_ids = ds.seal_day("2026-11-04", ZERO, [row(41, "2026-11-04T09:12:03.512Z"), down])
        self.assertEqual((day["count"], day["invalid"], day["paths"], invalid_ids), (2, 0, {"claude": 1, "rules": 1}, []))
        self.assertEqual(day["versions"]["prompt"], [P])
        self.assertEqual([e["receipt"]["reason"] for e in receipts_file["receipts"]], ["", "filter_down"])
        day, _, _, invalid_ids = ds.seal_day("2026-11-04", ZERO, [row(41, "2026-11-04T09:12:03.512Z"), dict(down, prompt=P)])
        self.assertEqual((day["count"], day["invalid"], invalid_ids), (1, 1, [42]))

    def test_reason_codes_match_receipts_js(self):
        """REASON_RE and UNSENT_REASONS hold exactly REASON_CODES and UNSENT_REASONS of src/logic/receipts.js, in its
        order, and the receipt check applies them (the Node side reads this file the same way)."""
        with open(os.path.join(ROOT, "src", "logic", "receipts.js"), encoding="utf-8") as f:
            source = f.read()

        def js_list(name):
            found = re.search(r"^export const %s = (\[[^\]\n]*\]);$" % name, source, re.M)
            self.assertIsNotNone(found, name)
            return json.loads(found.group(1))

        codes, unsent = js_list("REASON_CODES"), js_list("UNSENT_REASONS")
        self.assertIn("filter_down", codes)
        self.assertEqual(ds.REASON_RE.pattern.split("|"), ["http_[1-5][0-9][0-9]" if c == "http_NNN" else c for c in codes])
        self.assertEqual(ds.UNSENT_REASONS, tuple(unsent))
        base = row(7, "2026-11-04T10:00:00.000Z", path="rules", model="")
        for code in codes:
            for example in (("http_100", "http_529", "http_599") if code == "http_NNN" else (code,)):
                sent = code not in unsent
                good = dict(base, reason=example, prompt=P if sent else "")
                self.assertEqual(ds.row_to_receipt(good)["reason"], example)
                with self.assertRaises(ds.Invalid, msg=example) as caught:
                    ds.row_to_receipt(dict(good, prompt="" if sent else P))
                self.assertEqual(str(caught.exception), "prompt_rule", example)
        for bad in ("http_NNN", "http_600", "http_099", "filter_down: version", "Filter_down", "other\n", ""):
            with self.assertRaises(ds.Invalid, msg=repr(bad)):
                ds.row_to_receipt(dict(base, reason=bad, prompt=P))

    def test_created_at_forms(self):
        for value in ("2026-11-04T09:12:03.512Z", "2026-11-04 09:12:03.512", "2026-11-04T09:12:03.512"):
            self.assertEqual(ds.receipt_time(value), "2026-11-04T09:12:03.512Z", value)
        self.assertEqual(ds.receipt_time("2026-11-04 09:12:03.5"), "2026-11-04T09:12:03.500Z")
        self.assertEqual(ds.receipt_time("2026-11-04T09:12:03Z"), "2026-11-04T09:12:03.000Z")
        for value in ("2026-11-04T09:12:03.512+01:00", "2026-11-04T24:00:00.000Z", "2026-11-4T09:12:03.512Z",
                      "2026-11-04T09:12:03.5121Z", "", None, 1762247523512, "2026-11-04T09:12:03.512Z\n"):
            self.assertIsNone(ds.receipt_time(value), repr(value))
        self.assertIsNone(ds.parse_date("20261104"))
        self.assertIsNone(ds.parse_date("2026-02-30"))
        self.assertIsNone(ds.parse_date("2026-11-04\n"))

    def test_seal_day_rules(self):
        rows = [row(3, "2026-11-04T10:00:00.000Z"), row(1, "2026-11-04T10:00:00.000Z"),
                row(2, "2026-11-04T09:00:00.000Z", category="x"), row(4, "2026-11-04T08:00:00.000Z")]
        a = ds.seal_day("2026-11-04", ZERO, rows)
        b = ds.seal_day("2026-11-04", ZERO, list(reversed(rows)))
        self.assertEqual(a[1], b[1])
        self.assertEqual([e["receipt"]["n"] for e in a[2]["receipts"]], [4, 1, 3])
        self.assertEqual((a[0]["count"], a[0]["invalid"], a[3]), (3, 1, [2]))
        with self.assertRaises(ds.OtherDay):
            ds.seal_day("2026-11-04", ZERO, [row(9, "2026-11-03T23:59:59.999Z")])
        empty = ds.seal_day("2026-11-04", ZERO, [])
        self.assertEqual((empty[0]["head"], empty[0]["count"]), (ZERO, 0))
        self.assertTrue(empty[1].endswith("}\n") and not empty[1].endswith("\n\n"))
        status, body = ds.seal_answer("2026-11-04", ZERO, [{}, row(9, "2026-11-03T23:00:00.000Z")])
        self.assertEqual((status, body["previous_day_rows"], body["rows"]), (200, 1, []))
        status, _ = ds.seal_answer("2026-11-04", ZERO, [row(9, "2026-11-02T23:00:00.000Z")])
        self.assertEqual(status, 500)

    def test_trim(self):
        rows = [row(1, "2026-11-04T01:00:00.000Z"), row(2, "2026-11-04T02:00:00.000Z"), row(3, "2026-11-04T03:00:00.000Z")]
        _, _, rf, _ = ds.seal_day("2026-11-04", ZERO, rows)
        cut = ds.t_millis("2026-11-04T02:00:00.000Z")
        changed, out = ds.trim_receipts(rf, cut)  # t < cutoff goes: receipt 1 only
        self.assertTrue(changed)
        self.assertEqual((out["dropped"], out["start_hash"]), (1, rf["receipts"][0]["entry_hash"]))
        changed, again = ds.trim_receipts(out, ds.t_millis("2026-11-04T02:30:00.000Z"))
        self.assertEqual((again["dropped"], len(again["receipts"])), (2, 1))
        self.assertEqual(ds.trim_receipts(again, ds.t_millis("2026-11-05T00:00:00.000Z")), (True, None))
        self.assertEqual(ds.trim_receipts(rf, ds.t_millis("2026-11-04T01:00:00.000Z")), (False, rf))  # not "<="
        day = ds.seal_day("2026-11-04", ZERO, rows)[0]
        self.assertEqual(ds.check_receipts_file(day, again), [])
        self.assertEqual(ds.check_receipts_file(day, dict(again, start_hash=rf["receipts"][0]["entry_hash"])),
                         ["receipt 0: entry_hash", "head"])
        self.assertEqual(ds.check_receipts_file(day, dict(again, dropped=1)), ["count"])

    def test_block_time(self):
        self.assertEqual(ds.block_time_of(1762319564), "2025-11-05T05:12:44Z")
        self.assertEqual(ds.block_time_of(2**32 - 1), "2106-02-07T06:28:15Z")
        for bad in (0, -1, True, 1.5, 1.7e12, 1762319564000, 2**32, 10**20, "1762319564", None):
            self.assertIsNone(ds.block_time_of(bad), repr(bad))

    def test_no_local_time_calls(self):
        """The server runs in Prague time; every date and age must be UTC (6.1)."""
        with open(SCRIPT, encoding="utf-8") as f:
            source = f.read()
        for pattern in (r"date\.today\(", r"datetime\.now\(\)", r"datetime\.today\(", r"\blocaltime\(", r"\bmktime\(",
                        r"utcnow\(", r"fromtimestamp\([^,)]*\)", r"time\.strftime\("):
            self.assertIsNone(re.search(pattern, source), pattern)


# ---------------------------------------------------------------------------------------------------------------
# Runs against a fake n8n


DAY1 = [row(41, "2026-11-04T09:12:03.512Z"), row(42, "2026-11-04T17:40:55.007Z", category="spam")]


class Runs(Case):
    def test_normal_run_and_rerun(self):
        fake = self.n8n({"2026-11-04": DAY1})
        code = self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04")
        self.assertEqual(code, 0, self.log)
        self.assertEqual(self.files(), ["day-2026-11-04.json", "index.json", "receipts-2026-11-04.json"])
        self.assertEqual(fake.calls, [{"date": "2026-11-04", "prev_root": ZERO}])
        index = self.index()
        self.assertEqual(index["days"][0]["files"], {"day": "day-2026-11-04.json", "ots": None,
                                                    "receipts": "receipts-2026-11-04.json"})
        self.assertEqual((index["sample"], index["keep_days"], index["last_error"]), (False, 7, None))
        self.assertEqual(index["days"][0]["sealed"], "2026-11-05T00:40:00Z")
        self.assertIs(index["days"][0]["late"], False)
        self.assertEqual(index["days"][0]["anchor"]["state"], "none")
        self.assertIs(index["days"][0]["intact"], True)
        self.assertEqual(index["log"], [{"at": "2026-11-05T00:40:00Z", "code": "sealed", "date": "2026-11-04"}])
        self.assertEqual(self.anchors()["last_sealed"]["date"], "2026-11-04")
        self.assertEqual(self.anchors()["days"]["2026-11-04"]["digest"],
                         hashlib.sha256(self.read("day-2026-11-04.json")).hexdigest())
        self.check()
        before = {n: self.read(n) for n in self.files()}
        mtime = os.stat(os.path.join(self.data, "index.json")).st_mtime_ns
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 0, self.log)
        self.assertEqual(len(fake.calls), 1)  # nothing new to seal
        self.assertEqual({n: self.read(n) for n in self.files()}, before)
        self.assertEqual(os.stat(os.path.join(self.data, "index.json")).st_mtime_ns, mtime)

    def test_catch_up_three_days(self):
        fake = self.n8n({"2026-11-04": DAY1, "2026-11-06": [row(43, "2026-11-06T08:00:00.000Z")]})
        self.assertEqual(self.run_seal(fake.url, "2026-11-07T03:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        self.assertEqual([c["date"] for c in fake.calls], ["2026-11-04", "2026-11-05", "2026-11-06"])
        roots = [json.loads(self.read("day-%s.json" % d)) for d in ("2026-11-04", "2026-11-05", "2026-11-06")]
        self.assertEqual(fake.calls[1]["prev_root"], roots[0]["root"])
        self.assertEqual(roots[2]["prev_root"], roots[1]["root"])
        self.assertNotIn("receipts-2026-11-05.json", self.files())
        self.check()

    def test_genesis_waits_for_0030_utc(self):
        fake = self.n8n({})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:20:00Z"), 0, self.log)
        self.assertEqual(fake.calls, [])
        self.assertEqual(self.index()["days"], [])

    def test_cross_check_tampered_answer(self):
        fake = self.n8n({"2026-11-04": DAY1})

        def wrong_root(answer):
            answer["day_file"] = answer["day_file"].replace('"count":2', '"count":3')
            return answer

        fake.tamper = wrong_root
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1, self.log)
        self.assertEqual(self.files(), ["index.json"])
        self.assertEqual(self.index()["last_error"]["code"], "cross_check")
        self.assertNotIn("last_sealed", {k for k, v in self.anchors().items() if v})

    def test_cross_check_changed_row(self):
        fake = self.n8n({"2026-11-04": DAY1})

        def changed_row(answer):
            answer["rows"][0]["priority"] = "vysoka"
            return answer

        fake.tamper = changed_row
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1, self.log)
        self.assertEqual(self.files(), ["index.json"])
        self.assertIn("cross_check", self.log)

    def test_cross_check_invalid_ids(self):
        fake = self.n8n({"2026-11-04": DAY1 + [row(43, "2026-11-04T20:00:00.000Z", category="x")]})

        def lost_id(answer):
            answer["invalid_ids"] = []
            return answer

        fake.tamper = lost_id
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1, self.log)
        self.assertIn("invalid_ids", self.log)

    def test_failed_genesis_then_good_run(self):
        fake = self.n8n({"2026-11-04": DAY1})
        fake.override["2026-11-04"] = (502, {"x": 1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z"), 1, self.log)
        self.assertEqual(self.files(), ["index.json"])
        self.assertEqual(self.index()["last_error"]["code"], "n8n_unreachable")
        self.assertIsNone(self.anchors()["last_sealed"])
        del fake.override["2026-11-04"]
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 0, self.log)
        self.assertIn("day-2026-11-04.json", self.files())
        self.assertEqual(json.loads(self.read("day-2026-11-04.json"))["prev_root"], ZERO)
        self.assertIsNone(self.index()["last_error"])

    def test_data_missing(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        os.unlink(os.path.join(self.data, "day-2026-11-05.json"))
        calls = len(fake.calls)
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T01:40:00Z"), 1, self.log)
        self.assertEqual(len(fake.calls), calls)
        self.assertEqual(self.index()["last_error"]["code"], "data_missing")
        self.assertNotIn("day-2026-11-05.json", self.files())
        # The gone day keeps its index entry (the day object it had), marked not intact while it is gone.
        self.assertEqual([(d["day"]["date"], d["intact"]) for d in self.index()["days"]],
                         [("2026-11-04", True), ("2026-11-05", False)])

    def test_late_receipts(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        fake.rows["2026-11-04"] = DAY1 + [row(44, "2026-11-04T23:59:59.000Z")]  # landed after the seal
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T00:40:00Z"), 0, self.log)
        index = self.index()
        self.assertEqual(index["last_error"]["code"], "late_receipts")
        self.assertEqual(index["last_error"]["date"], "2026-11-04")
        self.assertEqual(index["days"][0]["late_receipts"], 1)
        self.assertIn("day-2026-11-05.json", self.files())

    def test_previous_rows_count_invalid_too(self):
        bad = row(43, "2026-11-04T20:00:00.000Z", category="x")
        fake = self.n8n({"2026-11-04": DAY1 + [bad]})
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        self.assertNotIn("late_receipts", self.log)

    def test_unreachable_answers(self):
        for status in (404, 502, 503, 418):
            with self.subTest(status=status):
                fake = self.n8n({})
                fake.override["2026-11-04"] = (status, {"message": "x"})
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1)
                self.assertEqual(self.index()["last_error"]["code"], "n8n_unreachable")
                self.assertEqual(self.files(), ["index.json"])
        self.assertEqual(self.run_seal("http://127.0.0.1:9/webhook/pecet-dne", "2026-11-05T00:40:00Z"), 1)
        self.assertEqual(self.index()["last_error"]["code"], "n8n_unreachable")

    def test_stalled_answer(self):
        fake = self.n8n({})
        fake.override["2026-11-04"] = "stall"
        started = time.monotonic()
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1, self.log)
        self.assertLess(time.monotonic() - started, 2.9)
        self.assertEqual(self.index()["last_error"]["code"], "n8n_unreachable")

    def test_n8n_errors(self):
        for status, body in ((500, {"message": "Error in workflow"}), (400, {"ok": False, "error": "bad_request"}),
                             (200, {"ok": True})):
            with self.subTest(status=status):
                fake = self.n8n({})
                fake.override["2026-11-04"] = (status, body)
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1)
                self.assertEqual(self.index()["last_error"]["code"], "n8n_error")

    def test_409_is_quiet(self):
        fake = self.n8n({})
        fake.override["2026-11-04"] = (409, {"ok": False, "error": "day_not_over"})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        self.assertIsNone(self.index()["last_error"])
        self.assertEqual(self.files(), ["index.json"])

    def test_late_seal_trims_before_first_write(self):
        fake = self.n8n({"2026-11-04": DAY1})
        # 2026-11-11 17:00 UTC: receipt 41 (09:12 on the 4th) is past 168 hours, 42 (17:40) is not.
        self.assertEqual(self.run_seal(fake.url, "2026-11-11T17:00:00Z", "--genesis", "2026-11-04"), 0, self.log)
        rf = json.loads(self.read("receipts-2026-11-04.json"))
        self.assertEqual((rf["dropped"], [r["receipt"]["n"] for r in rf["receipts"]]), (1, [42]))
        index = self.index()
        self.assertIs(index["days"][0]["late"], True)
        trimmed = [e for e in index["log"] if e["code"] == "receipts_trimmed"]
        self.assertEqual(trimmed, [{"at": "2026-11-11T17:00:00Z", "code": "receipts_trimmed", "date": "2026-11-04"}])
        self.check()
        # An hour later both are gone and so is the file (by age: no error); the day file stays.
        self.assertEqual(self.run_seal(fake.url, "2026-11-11T18:00:00Z"), 0, self.log)
        self.assertNotIn("receipts-2026-11-04.json", self.files())
        index = self.index()
        self.assertIsNone(index["days"][0]["files"]["receipts"])
        self.assertIsNone(index["last_error"])
        self.assertEqual([c for c, d in self.events() if d == "2026-11-04"],
                         ["sealed", "receipts_trimmed", "receipts_trimmed"])
        # A run with nothing to drop adds no event.
        self.assertEqual(self.run_seal(fake.url, "2026-11-11T19:00:00Z"), 0, self.log)
        self.assertEqual(len([c for c, _ in self.events() if c == "receipts_trimmed"]), 2)

    def test_unreadable_receipts_file_goes(self):
        """It goes, but not silently: its receipts are younger than 168 hours, and the page would otherwise call them
        deleted after 7 days (chain-3)."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0)
        for content in (b"{not json", json.dumps({"v": 1, "date": "2026-11-04", "prev_root": ZERO,
                                                   "start_hash": ZERO, "dropped": 0, "receipts": []}).encode()):
            with self.subTest(content=content[:20]):
                self.write("receipts-2026-11-04.json", content)
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 1, self.log)
                self.assertNotIn("receipts-2026-11-04.json", self.files())
                index = self.index()
                self.assertEqual(index["last_error"], {"at": "2026-11-05T01:40:00Z", "code": "write_failed",
                                                       "date": "2026-11-04"})
                self.assertEqual(self.events()[-1], ("receipts_removed", "2026-11-04"))
                self.assertIsNone(index["days"][0]["files"]["receipts"])
        self.assertEqual([c for c, _ in self.events()], ["sealed", "receipts_removed", "receipts_removed"])

    def test_leftover_temp_files_are_removed(self):
        fake = self.n8n({})
        os.makedirs(self.data)
        with open(os.path.join(self.data, ".tmp-abc"), "w") as f:
            f.write("x")
        self.run_seal(fake.url, "2026-11-05T00:20:00Z")
        self.assertNotIn(".tmp-abc", self.files())

    @unittest.skipUnless(POSIX, "file modes only mean something on Linux")
    def test_published_modes_under_umask_077(self):
        fake = self.n8n({"2026-11-04": DAY1})
        old = os.umask(0o077)
        try:
            self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0)
        finally:
            os.umask(old)
        for name in self.files():
            self.assertEqual(os.stat(os.path.join(self.data, name)).st_mode & 0o777, 0o644, name)
        self.assertEqual(os.stat(os.path.join(self.state, "anchors.json")).st_mode & 0o777, 0o600)

    def test_tz_prague_at_2340_utc(self):
        """A subprocess in Prague time at 23:40 UTC of the 4th (00:40 on the 5th in Prague): the 4th is not over."""
        fake = self.n8n({"2026-11-03": [row(1, "2026-11-03T12:00:00.000Z")]})
        env = dict(os.environ, TZ="Europe/Prague")
        res = subprocess.run([sys.executable, "-X", "utf8", SCRIPT, "--n8n", fake.url, "--data", self.data,
                              "--state", self.state, "--no-stamp", "--now", "2026-11-04T23:40:00Z"],
                             env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual([c["date"] for c in fake.calls], ["2026-11-03"])
        self.assertEqual(self.files(), ["day-2026-11-03.json", "index.json", "receipts-2026-11-03.json"])


class Locking(Case):
    HOLD = r'''
import importlib.util, sys, time
spec = importlib.util.spec_from_file_location("ds", sys.argv[1])
ds = importlib.util.module_from_spec(spec); spec.loader.exec_module(ds)
lock = ds.acquire_lock(sys.argv[2], 0)
print("held", flush=True)
time.sleep(float(sys.argv[3]))
'''

    def hold(self, seconds):
        os.makedirs(self.state, exist_ok=True)
        os.makedirs(self.data, exist_ok=True)
        proc = subprocess.Popen([sys.executable, "-c", self.HOLD, SCRIPT, os.path.join(self.state, "lock"), str(seconds)],
                                stdout=subprocess.PIPE, text=True)
        self.assertEqual(proc.stdout.readline().strip(), "held")
        return proc

    def test_busy_lock_exits_0(self):
        fake = self.n8n({"2026-11-04": DAY1})
        proc = self.hold(5)
        try:
            self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0)
            self.assertIn("busy", self.log)
            self.assertEqual(fake.calls, [])
        finally:
            proc.kill()
            proc.communicate()

    def test_wait_lock(self):
        fake = self.n8n({"2026-11-04": DAY1})
        proc = self.hold(2)
        try:
            code = self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", "--wait-lock", "20")
            self.assertEqual(code, 0, self.log)
            self.assertIn("day-2026-11-04.json", self.files())
        finally:
            proc.kill()
            proc.communicate()

    def test_wait_lock_that_runs_out_is_not_a_success(self):
        """The deploy's run (--wait-lock) that never got the lock did nothing: exit 3, which fails the deploy."""
        fake = self.n8n({"2026-11-04": DAY1})
        proc = self.hold(8)
        try:
            code = self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", "--wait-lock", "1")
            self.assertEqual(code, ds.EXIT_BUSY, self.log)
            self.assertIn("busy", self.log)
            self.assertEqual(fake.calls, [])
            self.assertEqual(self.files(), [])
        finally:
            proc.kill()
            proc.communicate()


# ---------------------------------------------------------------------------------------------------------------
# The order of a run, the upgrade budget and durable .ots files


class RunOrder(Case):
    LATER = "2026-11-11T18:00:00Z"  # both receipts of the 4th are past 168 hours

    def sealed_and_stamped(self, days=1):
        fake = self.n8n({"2026-11-04": DAY1})
        now = "2026-11-%02dT00:40:00Z" % (4 + days)
        self.assertEqual(self.run_seal(fake.url, now, "--genesis", "2026-11-04", stamp=True), 0, self.log)
        self.assertEqual(len([f for f in self.files() if f.endswith(".ots")]), days)
        fake.override["2026-11-%02d" % (4 + days)] = (409, {"ok": False, "error": "day_not_over"})
        return fake

    def test_trim_and_index_come_before_any_ots_work(self):
        """The cron line's timeout kills the job in the middle of an upgrade (SystemExit stands for the SIGTERM):
        the receipts past 168 hours are already gone and index.json is already this run's."""
        fake = self.sealed_and_stamped()
        seen = {}

        def stamp(run):
            seen["receipts"] = os.path.exists(os.path.join(self.data, "receipts-2026-11-04.json"))
            seen["updated"] = json.loads(self.read("index.json"))["updated"]

        with mock.patch.object(ds.Run, "stamp", autospec=True, side_effect=stamp), \
                mock.patch.object(ds.Run, "upgrade", side_effect=SystemExit(124)), \
                contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit):
                ds.main(["--n8n", fake.url, "--data", self.data, "--state", self.state, "--now", self.LATER,
                         "--ots", self.ots, "--explorers", "http://127.0.0.1:9"])
        self.assertEqual(seen, {"receipts": False, "updated": self.LATER})
        self.assertNotIn("receipts-2026-11-04.json", self.files())
        index = self.index()
        self.assertEqual(index["updated"], self.LATER)
        self.assertIsNone(index["days"][0]["files"]["receipts"])
        self.assertIn(("receipts_trimmed", "2026-11-04"), self.events())

    def test_upgrade_budget_and_turns(self):
        """Upgrades that keep running into their kill stop at the budget, and the next run starts with the days that
        waited longest."""
        fake = self.sealed_and_stamped(days=3)
        os.environ["FAKE_OTS_MODE"] = "sleep"
        firsts = []
        for hour in (1, 2, 3):
            started = time.monotonic()
            code = self.run_seal(fake.url, "2026-11-07T%02d:40:00Z" % hour, "--upgrade-timeout", "1",
                                 "--upgrade-budget", "0.5", stamp=True)
            self.assertEqual(code, 0, self.log)
            self.assertLess(time.monotonic() - started, 15)
            tried = re.findall(r"(2026-11-0[4-6]): ots upgrade killed", self.log)
            self.assertEqual(len(tried), 1, self.log)
            self.assertIn("upgrade budget of 0.5 s spent", self.log)
            firsts.append(tried[0])
        self.assertEqual(firsts, ["2026-11-04", "2026-11-05", "2026-11-06"])

    def test_ots_files_are_published_synced(self):
        """The stamp's .ots is written to a temporary file that is fsynced before it is linked, and the folder is
        fsynced after the link; the upgrade's the same with a rename. Nothing is linked or renamed out of work/.
        sync_folder is a no-op on Windows, so the test checks that it is called with the data folder."""
        seen = []
        real_write_temp, real_sync, real_fsync = ds.write_temp, ds.sync_folder, os.fsync
        real_link, real_rename = os.link, os.replace

        def write_temp(folder, data, mode):
            seen.append(("temp", data.startswith(ds.OTS_MAGIC)))
            tmp = real_write_temp(folder, data, mode)
            seen.append(("temp done",))
            return tmp

        def fsync(fd):
            seen.append(("fsync",))
            return real_fsync(fd)

        def sync_folder(folder):
            seen.append(("sync", os.path.abspath(folder)))
            return real_sync(folder)

        def link(src, dst):
            seen.append(("link", os.path.abspath(src), os.path.basename(dst)))
            return real_link(src, dst)

        def rename(src, dst):
            seen.append(("rename", os.path.abspath(src), os.path.basename(dst)))
            return real_rename(src, dst)

        fake = self.n8n({"2026-11-04": DAY1})
        with mock.patch.object(ds, "write_temp", write_temp), mock.patch.object(ds, "sync_folder", sync_folder), \
                mock.patch.object(ds.os, "fsync", fsync), mock.patch.object(ds.os, "link", link), \
                mock.patch.object(ds.os, "replace", rename):
            self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0,
                             self.log)
            os.environ["FAKE_OTS_MODE"] = "bitcoin"
            self.assertEqual(self.run_seal(fake.url, "2026-11-05T05:40:00Z", stamp=True), 0, self.log)
        work = os.path.abspath(os.path.join(self.state, "work"))
        for e in seen:
            if e[0] in ("link", "rename"):
                self.assertNotEqual(os.path.dirname(e[1]), work, e)
        published = [i for i, e in enumerate(seen) if e[0] in ("link", "rename") and e[2] == "day-2026-11-04.json.ots"]
        self.assertEqual([seen[i][0] for i in published], ["link", "rename"])
        for i in published:
            start = max(k for k in range(i) if seen[k][0] == "temp")
            self.assertEqual(seen[start], ("temp", True))  # the .ots's own temporary file
            self.assertIn(("fsync",), seen[start:i])  # synced before the link or the rename
            after = seen[i + 1:]
            stop = next((k for k, e in enumerate(after) if e[0] == "temp"), len(after))
            self.assertIn(("sync", os.path.abspath(self.data)), after[:stop])  # and the folder after it
        self.assertIn(bitcoin_att(921034), self.read("day-2026-11-04.json.ots"))


# ---------------------------------------------------------------------------------------------------------------
# The tripwire: day files and .ots files the job did not write as they are


class Tripwire(Case):
    def sealed(self, now="2026-11-05T00:40:00Z", stamp=True):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, now, "--genesis", "2026-11-04", stamp=stamp), 0, self.log)
        return fake

    def test_changed_day_file(self):
        fake = self.sealed(now="2026-11-06T00:40:00Z")
        original = self.read("day-2026-11-04.json")
        ots = self.read("day-2026-11-04.json.ots")
        self.write("day-2026-11-04.json", original.replace(b'"invalid":0', b'"invalid":1'))
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T01:40:00Z", stamp=True), 1, self.log)
        index = self.index()
        self.assertEqual(index["last_error"], {"at": "2026-11-06T01:40:00Z", "code": "day_changed",
                                               "date": "2026-11-04"})
        self.assertEqual([d["intact"] for d in index["days"]], [False, True])
        self.assertEqual(self.read("day-2026-11-04.json.ots"), ots)  # never re-stamped or upgraded
        self.assertEqual(self.events().count(("day_changed", "2026-11-04")), 1)
        # Every later run reports it again, journals it no more, and never stamps that day, even without a .ots.
        os.unlink(os.path.join(self.data, "day-2026-11-04.json.ots"))
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T02:40:00Z", stamp=True), 1, self.log)
        self.assertNotIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual(self.index()["last_error"]["code"], "day_changed")
        # Sticky: putting the old bytes back does not clear it; only a person does, in anchors.json.
        self.write("day-2026-11-04.json", original)
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T03:40:00Z", stamp=True), 1, self.log)
        self.assertIs(self.index()["days"][0]["intact"], False)
        self.assertEqual(self.events().count(("day_changed", "2026-11-04")), 1)
        state = self.anchors()
        self.assertIs(state["days"]["2026-11-04"]["intact"], False)
        # The person (server/README.md): intact back to true, and, since its .ots is gone too, ots_sha removed so
        # the day is stamped again. With intact alone the gone .ots is reported, never stamped silently.
        state["days"]["2026-11-04"]["intact"] = True
        self.set_anchors(state)
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T03:50:00Z", stamp=True), 1, self.log)
        self.assertEqual(self.index()["last_error"]["code"], "data_missing")
        self.assertNotIn("day-2026-11-04.json.ots", self.files())
        state = self.anchors()
        del state["days"]["2026-11-04"]["ots_sha"]
        self.set_anchors(state)
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T04:40:00Z", stamp=True), 0, self.log)
        index = self.index()
        self.assertEqual(([d["intact"] for d in index["days"]], index["last_error"]), ([True, True], None))
        self.assertIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual(self.events()[-1], ("stamped", "2026-11-04"))

    def test_no_day_is_chained_onto_a_changed_day(self):
        fake = self.sealed(stamp=False)
        text = self.read("day-2026-11-04.json")
        self.write("day-2026-11-04.json", text.replace(b"\n", b" \n"))
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T00:40:00Z"), 1, self.log)
        self.assertEqual([c["date"] for c in fake.calls], ["2026-11-04"])
        self.assertNotIn("day-2026-11-05.json", self.files())
        self.assertEqual(self.index()["last_error"]["code"], "day_changed")

    def test_ots_for_another_file(self):
        fake = self.sealed()
        other = ots_file(b"\x11" * 32, pending_att())
        self.write("day-2026-11-04.json.ots", other)
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 1, self.log)
        self.assertEqual(self.read("day-2026-11-04.json.ots"), other)
        index = self.index()
        self.assertEqual((index["last_error"]["code"], index["days"][0]["intact"]), ("day_changed", False))
        self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("stamped", "2026-11-04"),
                                         ("day_changed", "2026-11-04")])

    def assert_replaced(self, broken):
        day = self.read("day-2026-11-04.json")
        new = self.read("day-2026-11-04.json.ots")
        self.assertTrue(ds.ots_ok(new, day))
        kept = os.listdir(os.path.join(self.state, "broken"))
        self.assertEqual(len(kept), 1)
        with open(os.path.join(self.state, "broken", kept[0]), "rb") as f:
            self.assertEqual(f.read(), broken)
        self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("stamped", "2026-11-04"),
                                         ("ots_replaced", "2026-11-04")])
        entry = self.index()["days"][0]
        self.assertIs(entry["intact"], True)
        self.assertEqual(entry["files"]["ots"], "day-2026-11-04.json.ots")
        self.check()

    def test_truncated_ots_is_stamped_again(self):
        """A crash right after the stamp can leave the .ots empty or cut off; the day file is intact, so the job
        stamps it again (a later block) and journals ots_replaced. Cut within the header: found without the
        library too."""
        for cut in (0, 20, OTS_HEAD - 1):
            with self.subTest(cut=cut):
                self.tearDown()
                self.setUp()
                fake = self.sealed()
                broken = self.read("day-2026-11-04.json.ots")[:cut]
                self.write("day-2026-11-04.json.ots", broken)
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 0, self.log)
                self.assertIsNone(self.index()["last_error"])
                self.assertEqual(self.index()["days"][0]["anchor"]["stamped"], "2026-11-05T01:40:00Z")
                self.assert_replaced(broken)

    @unittest.skipUnless(ds.OTS_LIB, "needs the opentimestamps library (the venv)")
    def test_ots_cut_after_its_header_is_stamped_again(self):
        fake = self.sealed()
        broken = self.read("day-2026-11-04.json.ots")[:OTS_HEAD + 3]
        self.write("day-2026-11-04.json.ots", broken)
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 0, self.log)
        self.assert_replaced(broken)

    def test_broken_ots_while_the_calendars_are_down(self):
        fake = self.sealed()
        self.write("day-2026-11-04.json.ots", b"")
        os.environ["FAKE_OTS_MODE"] = "fail"
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 0, self.log)
        entry = self.index()["days"][0]
        self.assertEqual((entry["files"]["ots"], entry["anchor"]["state"]), (None, "none"))
        self.assertEqual(self.index()["last_error"]["code"], "stamp_failed")
        os.environ["FAKE_OTS_MODE"] = "ok"
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T02:40:00Z", stamp=True), 0, self.log)
        self.assert_replaced(b"")

    def strip_digests(self):
        """anchors.json as the job before the tripwire left it: no digest, intact, ots_sha or "tripwire"."""
        state = self.anchors()
        del state["tripwire"]
        for st in state["days"].values():
            st.pop("digest")
            st.pop("intact")
            st.pop("ots_sha", None)
        self.set_anchors(state)

    def test_trust_on_first_use(self):
        """Days sealed before the tripwire have no digest on record: the first run takes it from the day file (or its
        .ots), and from then on a change is caught."""
        fake = self.sealed(now="2026-11-06T00:40:00Z")
        self.strip_digests()
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T01:40:00Z", stamp=True), 0, self.log)
        self.assertEqual(self.log.count("trust on first use"), 2)
        state = self.anchors()
        for day in ("2026-11-04", "2026-11-05"):
            self.assertEqual(state["days"][day]["digest"], hashlib.sha256(self.read("day-%s.json" % day)).hexdigest())
        self.assertEqual([d["intact"] for d in self.index()["days"]], [True, True])
        self.assertNotIn("day_changed", [c for c, _ in self.events()])
        self.write("day-2026-11-05.json", self.read("day-2026-11-05.json").replace(b'"count":0', b'"count":1'))
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T02:40:00Z", stamp=True), 1, self.log)
        self.assertEqual((self.index()["last_error"]["code"], self.index()["last_error"]["date"]),
                         ("day_changed", "2026-11-05"))

    def test_trust_on_first_use_prefers_the_ots(self):
        fake = self.sealed()
        original = self.read("day-2026-11-04.json")
        self.strip_digests()
        self.write("day-2026-11-04.json", original.replace(b'"invalid":0', b'"invalid":1'))
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 1, self.log)
        self.assertIn("from its .ots, trust on first use", self.log)
        self.assertEqual(self.anchors()["days"]["2026-11-04"]["digest"], hashlib.sha256(original).hexdigest())
        self.assertEqual(self.index()["last_error"]["code"], "day_changed")

    def test_trust_on_first_use_without_ots(self):
        fake = self.sealed(stamp=False)
        self.strip_digests()
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 0, self.log)
        self.assertIn("from its day file, trust on first use", self.log)
        self.assertEqual(self.anchors()["days"]["2026-11-04"]["digest"],
                         hashlib.sha256(self.read("day-2026-11-04.json")).hexdigest())
        self.assertIs(self.anchors()["tripwire"], True)

    def planted_day(self, day, prev_day):
        """A valid empty day file for day, chained onto prev_day's root: one the job never linked."""
        root = json.loads(self.read("day-%s.json" % prev_day))["root"]
        self.write("day-%s.json" % day, ds.seal_day(day, root, [])[1].encode())

    def test_trust_on_first_use_covers_only_days_the_job_sealed(self):
        """Even on the first run, a day file newer than the last day the job sealed, with no state, is not trusted."""
        fake = self.sealed(stamp=False)
        self.strip_digests()
        self.planted_day("2026-11-05", "2026-11-04")
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 1, self.log)
        self.assertEqual(self.log.count("trust on first use"), 1)
        index = self.index()
        self.assertEqual([(d["day"]["date"], d["intact"]) for d in index["days"]],
                         [("2026-11-04", True), ("2026-11-05", False)])
        self.assertEqual(self.events()[-1], ("day_changed", "2026-11-05"))

    def test_planted_day_file(self):
        """After the first run every day file the job links has its SHA-256 on record before the link, so one with
        none is not the job's: day_changed, nothing chained onto it, the real day never replaced by it."""
        fake = self.sealed(now="2026-11-06T00:40:00Z", stamp=False)
        self.planted_day("2026-11-06", "2026-11-05")  # at 01:40 on the 6th, before that day was even over
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T01:40:00Z"), 1, self.log)
        index = self.index()
        self.assertEqual(index["last_error"], {"at": "2026-11-06T01:40:00Z", "code": "day_changed",
                                               "date": "2026-11-06"})
        self.assertEqual([(d["day"]["date"], d["intact"], d["sealed"]) for d in index["days"]][2],
                         ("2026-11-06", False, None))
        fake.rows["2026-11-06"] = [row(50, "2026-11-06T10:00:00.000Z")]
        self.assertEqual(self.run_seal(fake.url, "2026-11-07T00:40:00Z"), 1, self.log)
        self.assertEqual([c["date"] for c in fake.calls], ["2026-11-04", "2026-11-05"])
        # A person removes the planted file and its entry in anchors.json: the real 6th is sealed, row 50 in it.
        os.unlink(os.path.join(self.data, "day-2026-11-06.json"))
        state = self.anchors()
        del state["days"]["2026-11-06"]
        self.set_anchors(state)
        self.assertEqual(self.run_seal(fake.url, "2026-11-07T01:40:00Z"), 0, self.log)
        self.assertEqual(json.loads(self.read("day-2026-11-06.json"))["count"], 1)
        self.assertEqual(([d["intact"] for d in self.index()["days"]], self.index()["last_error"]),
                         ([True, True, True], None))
        self.assertEqual(self.events()[-2:], [("day_changed", "2026-11-06"), ("sealed", "2026-11-06")])
        self.check()

    def test_deleted_day_file_in_the_middle(self):
        """A day file gone from the middle of the chain: data_missing on every run while it is gone, its index entry
        kept (not intact), nothing journaled; put back with its bytes, it is intact again."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-07T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        original = self.read("day-2026-11-05.json")
        os.unlink(os.path.join(self.data, "day-2026-11-05.json"))
        for hour in (1, 2):
            self.assertEqual(self.run_seal(fake.url, "2026-11-07T%02d:40:00Z" % hour), 1, self.log)
            index = self.index()
            self.assertEqual(index["last_error"]["code"], "data_missing")
            self.assertEqual(index["last_error"]["date"], "2026-11-05")
            self.assertEqual([(d["day"]["date"], d["intact"]) for d in index["days"]],
                             [("2026-11-04", True), ("2026-11-05", False), ("2026-11-06", True)])
            self.assertEqual(index["days"][1]["day"], json.loads(original))
        self.assertEqual([c for c, _ in self.events()], ["sealed", "sealed", "sealed"])
        self.write("day-2026-11-05.json", original)
        self.assertEqual(self.run_seal(fake.url, "2026-11-07T03:40:00Z"), 0, self.log)
        self.assertEqual(([d["intact"] for d in self.index()["days"]], self.index()["last_error"]),
                         ([True, True, True], None))
        self.check()

    def test_changed_day_file_not_json(self):
        """A day file changed into something that is not strict JSON (here a duplicate key) keeps its index entry,
        with intact false and the day object the job published."""
        fake = self.sealed(now="2026-11-06T00:40:00Z", stamp=False)
        original = self.read("day-2026-11-04.json")
        for hour, changed in enumerate((b'{"v":1,' + original[1:], original[:40], b"\xff\xfe" + original,
                                        b"[" * 200000), 1):
            with self.subTest(changed=changed[:12]):
                self.write("day-2026-11-04.json", changed)
                now = "2026-11-06T%02d:40:00Z" % hour
                self.assertEqual(self.run_seal(fake.url, now), 1, self.log)
                self.assertNotIn("run_failed", self.log)
                index = self.index()
                self.assertEqual(index["last_error"], {"at": now, "code": "day_changed", "date": "2026-11-04"})
                self.assertEqual([(d["day"]["date"], d["intact"]) for d in index["days"]],
                                 [("2026-11-04", False), ("2026-11-05", True)])
                self.assertEqual(index["days"][0]["day"], json.loads(original))
        self.assertEqual(self.events().count(("day_changed", "2026-11-04")), 1)

    def test_deleted_ots_is_reported_not_stamped_again(self):
        """The .ots the job published is gone: data_missing on every run, the anchor on record kept, never a new stamp
        behind the page's back. Put back, all is well; to have the day stamped again, a person removes ots_sha."""
        fake = self.sealed()
        ots = self.read("day-2026-11-04.json.ots")
        os.unlink(os.path.join(self.data, "day-2026-11-04.json.ots"))
        for hour in (1, 2):
            self.assertEqual(self.run_seal(fake.url, "2026-11-05T%02d:40:00Z" % hour, stamp=True), 1, self.log)
            self.assertNotIn("day-2026-11-04.json.ots", self.files())
            index = self.index()
            self.assertEqual(index["last_error"]["code"], "data_missing")
            entry = index["days"][0]
            self.assertEqual((entry["intact"], entry["files"]["ots"]), (True, None))
            self.assertEqual((entry["anchor"]["state"], entry["anchor"]["stamped"]), ("pending", "2026-11-05T00:40:00Z"))
            self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("stamped", "2026-11-04")])
        self.write("day-2026-11-04.json.ots", ots)
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T03:40:00Z", stamp=True), 0, self.log)
        self.assertIsNone(self.index()["last_error"])
        os.unlink(os.path.join(self.data, "day-2026-11-04.json.ots"))
        state = self.anchors()
        del state["days"]["2026-11-04"]["ots_sha"]
        self.set_anchors(state)
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T04:40:00Z", stamp=True), 0, self.log)
        self.assertIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual(self.events()[-1], ("stamped", "2026-11-04"))

    def test_swapped_ots_is_a_change(self):
        """The job's upgraded .ots replaced by its earlier version (or any other .ots for the same day file): not the
        bytes the job published last, so day_changed. A person who puts an older .ots back on purpose records its
        SHA-256 as ots_sha; with the library, the anchor then goes back to what that file holds."""
        fake = self.sealed()
        pending_only = self.read("day-2026-11-04.json.ots")
        os.environ["FAKE_OTS_MODE"] = "bitcoin"
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T05:40:00Z", stamp=True), 0, self.log)
        upgraded = self.read("day-2026-11-04.json.ots")
        self.assertNotEqual(upgraded, pending_only)
        self.assertEqual(self.anchors()["days"]["2026-11-04"]["ots_sha"], hashlib.sha256(upgraded).hexdigest())
        self.write("day-2026-11-04.json.ots", pending_only)
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T06:40:00Z", stamp=True), 1, self.log)
        index = self.index()
        self.assertEqual((index["last_error"]["code"], index["days"][0]["intact"]), ("day_changed", False))
        self.assertEqual(self.read("day-2026-11-04.json.ots"), pending_only)  # left as it is, never upgraded
        state = self.anchors()
        state["days"]["2026-11-04"].update(intact=True, ots_sha=hashlib.sha256(pending_only).hexdigest())
        self.set_anchors(state)
        os.environ["FAKE_OTS_MODE"] = "ok"
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T07:40:00Z", stamp=True), 0, self.log)
        self.assertIsNone(self.index()["last_error"])
        if ds.OTS_LIB:
            self.assertEqual(self.index()["days"][0]["anchor"]["state"], "pending")
            self.assertIn("back to pending", self.log)


# ---------------------------------------------------------------------------------------------------------------
# A run that stops between a link and the state save that records it (SystemExit stands for a kill or a power cut)


class CrashWindows(Case):
    def stop_at(self, url, now, target, before=False, stamp=False):
        """One run that stops right after (or right before) create_file publishes a file named target."""
        real = ds.create_file

        def create(folder, name, data):
            if name == target and before:
                raise SystemExit("stopped before the link")
            result = real(folder, name, data)
            if name == target:
                raise SystemExit("stopped after the link")
            return result

        with mock.patch.object(ds, "create_file", create), self.assertRaises(SystemExit):
            self.run_seal(url, now, "--genesis", "2026-11-04", stamp=stamp)

    def test_stop_right_after_the_day_file_link(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.stop_at(fake.url, "2026-11-05T00:40:00Z", "day-2026-11-04.json")
        self.assertIn("day-2026-11-04.json", self.files())
        self.assertEqual(self.anchors()["days"]["2026-11-04"]["pending"], "sealed")
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 0, self.log)
        self.assertIn("linked by a run that stopped before recording it", self.log)
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(self.events(), [("sealed", "2026-11-04")])
        entry = self.index()["days"][0]
        self.assertEqual((entry["sealed"], entry["intact"]), ("2026-11-05T00:40:00Z", True))
        state = self.anchors()
        self.assertNotIn("pending", state["days"]["2026-11-04"])
        self.assertEqual(state["last_sealed"]["date"], "2026-11-04")
        self.check()

    def test_stop_right_after_the_ots_link(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.stop_at(fake.url, "2026-11-05T00:40:00Z", "day-2026-11-04.json.ots", stamp=True)
        self.assertIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 0, self.log)
        self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("stamped", "2026-11-04")])
        anchor = self.index()["days"][0]["anchor"]
        self.assertEqual((anchor["state"], anchor["stamped"]), ("pending", "2026-11-05T00:40:00Z"))
        self.assertIsNone(self.index()["last_error"])

    def test_stop_right_before_the_links(self):
        """The state announced the file, the link never happened: the next run publishes it, journaled once."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.stop_at(fake.url, "2026-11-05T00:40:00Z", "day-2026-11-04.json", before=True)
        self.assertNotIn("day-2026-11-04.json", self.files())
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 0, self.log)
        self.assertNotIn("data_missing", self.log)
        self.assertEqual(self.events(), [("sealed", "2026-11-04")])
        self.stop_at(fake.url, "2026-11-05T02:40:00Z", "day-2026-11-04.json.ots", before=True, stamp=True)
        self.assertNotIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T03:40:00Z", stamp=True), 0, self.log)
        self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("stamped", "2026-11-04")])
        self.assertEqual(self.index()["days"][0]["anchor"]["stamped"], "2026-11-05T03:40:00Z")
        self.assertIsNone(self.index()["last_error"])

    def test_stop_right_after_the_broken_ots_moved(self):
        """ots_broken is on record before the move, so the new stamp is still journaled ots_replaced."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0)
        self.write("day-2026-11-04.json.ots", b"")
        real = os.replace

        def replace(src, dst):
            real(src, dst)
            if os.path.basename(os.path.dirname(dst)) == "broken":
                raise SystemExit("stopped after the move")

        with mock.patch.object(ds.os, "replace", replace), self.assertRaises(SystemExit):
            self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True)
        self.assertNotIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T02:40:00Z", stamp=True), 0, self.log)
        self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("stamped", "2026-11-04"),
                                         ("ots_replaced", "2026-11-04")])

    def test_stop_inside_the_upgrade(self):
        """Stopped before or after the upgraded .ots's rename: either file is the job's, no false day_changed."""
        for after in (False, True):
            with self.subTest(after=after):
                self.tearDown()
                self.setUp()
                fake = self.n8n({"2026-11-04": DAY1})
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04",
                                               stamp=True), 0)
                real = ds.replace_file

                def replace_file(folder, name, data, mode=0o644):
                    if name.endswith(".ots") and not after:
                        raise SystemExit("stopped before the rename")
                    real(folder, name, data, mode)
                    if name.endswith(".ots"):
                        raise SystemExit("stopped after the rename")

                os.environ["FAKE_OTS_MODE"] = "bitcoin"
                with mock.patch.object(ds, "replace_file", replace_file), self.assertRaises(SystemExit):
                    self.run_seal(fake.url, "2026-11-05T05:40:00Z", stamp=True)
                os.environ["FAKE_OTS_MODE"] = "ok"
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T06:40:00Z", stamp=True), 0, self.log)
                self.assertIsNone(self.index()["last_error"])
                st = self.anchors()["days"]["2026-11-04"]
                self.assertEqual(st["ots_sha"], hashlib.sha256(self.read("day-2026-11-04.json.ots")).hexdigest())
                self.assertNotIn("ots_next", st)
                self.assertEqual(after, bitcoin_att(921034) in self.read("day-2026-11-04.json.ots"))


# ---------------------------------------------------------------------------------------------------------------
# The journal


class Journal(Case):
    def event(self, k):
        day = "2026-10-%02d" % (1 + k % 28)
        return {"at": "%sT%02d:%02d:00Z" % (day, k // 60 % 24, k % 60), "code": ds.JOURNAL_CODES[k % 9], "date": day}

    def test_caps(self):
        """The state keeps the newest 1000 events, index.json the newest 100, both oldest first."""
        os.makedirs(self.state)
        old = sorted((self.event(k) for k in range(1100)), key=lambda e: e["at"])
        with open(os.path.join(self.state, ds.JOURNAL_NAME), "w", encoding="utf-8", newline="\n") as f:
            f.write("".join(json.dumps(e) + "\n" for e in old))
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        lines = self.journal_lines()
        new = {"at": "2026-11-05T00:40:00Z", "code": "sealed", "date": "2026-11-04"}
        self.assertEqual(lines, old[-999:] + [new])
        self.assertEqual(self.index()["log"], (old[-999:] + [new])[-100:])
        self.check()

    def test_codes_only_from_the_set(self):
        run = ds.Run(ds.parse_args(["--data", self.data, "--state", self.state, "--now", "2026-11-05T00:40:00Z"]))
        for code, day in (("resealed", "2026-11-04"), ("sealed", "2026-11-4"), ("sealed", None), ("Sealed", "2026-11-04")):
            with self.assertRaises(ValueError, msg=code):
                run.journal(code, day)
        good = {"at": "2026-11-05T00:40:00Z", "code": "sealed", "date": "2026-11-04"}
        self.assertTrue(ds.valid_event(good))
        for bad in (dict(good, note="x"), dict(good, at="2026-11-05T00:40:00.000Z"), dict(good, at="2026-11-05 00:40:00Z"),
                    dict(good, code="sealed again"), dict(good, date="2026-02-30"), {"at": good["at"], "code": "sealed"},
                    [good], None):
            self.assertFalse(ds.valid_event(bad), bad)

    def test_a_line_the_job_did_not_write(self):
        """Kept beside it for a person (write_failed); the valid events go on."""
        os.makedirs(self.state)
        a, b = self.event(1), self.event(2)
        raw = (json.dumps(a) + "\n" + json.dumps(dict(b, note="re-sealed by hand")) + "\nnot json\n").encode()
        with open(os.path.join(self.state, ds.JOURNAL_NAME), "wb") as f:
            f.write(raw)
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1, self.log)
        self.assertEqual(self.index()["last_error"]["code"], "write_failed")
        kept = [n for n in os.listdir(self.state) if n.startswith(ds.JOURNAL_NAME + ".bad-")]
        self.assertEqual(len(kept), 1)
        with open(os.path.join(self.state, kept[0]), "rb") as f:
            self.assertEqual(f.read(), raw)
        self.assertEqual(self.journal_lines(), [a, {"at": "2026-11-05T00:40:00Z", "code": "sealed",
                                                    "date": "2026-11-04"}])

    def test_journal_survives_an_unreadable_state(self):
        """anchors.json unreadable (data_missing): the trim still journals, and the journal is not lost."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        with open(os.path.join(self.state, "anchors.json"), "w") as f:
            f.write("{")
        self.assertEqual(self.run_seal(fake.url, "2026-11-12T00:40:00Z"), 1, self.log)
        self.assertEqual(self.index()["last_error"]["code"], "data_missing")
        self.assertEqual([e["code"] for e in self.journal_lines()], ["sealed", "receipts_trimmed"])

    def test_unreadable_journal_keeps_the_log_and_the_events(self):
        """journal.jsonl cannot be read (a root-owned 0600 file, EIO): the page keeps its log with this run's events
        after it, the events wait in journal.pending.jsonl, and the next run that can read the journal adds them, once
        (also when a run stops between saving the journal and removing the pending file)."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        real_read, real_unlink = ds.read_bytes, os.unlink
        pending = os.path.join(self.state, ds.PENDING_NAME)

        def unreadable(path):
            if os.path.basename(path) == ds.JOURNAL_NAME:
                raise PermissionError(13, "Permission denied", path)
            return real_read(path)

        with mock.patch.object(ds, "read_bytes", unreadable):
            self.assertEqual(self.run_seal(fake.url, "2026-11-06T00:40:00Z"), 1, self.log)
        index = self.index()
        self.assertEqual(index["last_error"]["code"], "write_failed")
        sealed = [("sealed", "2026-11-04"), ("sealed", "2026-11-05")]
        self.assertEqual(self.events(), sealed)
        self.assertEqual([e["date"] for e in self.journal_lines()], ["2026-11-04"])
        with open(pending, encoding="utf-8") as f:
            self.assertEqual([json.loads(x)["date"] for x in f.read().splitlines()], ["2026-11-05"])

        def stop_before_removing(path, *a, **k):
            if os.path.abspath(path) == os.path.abspath(pending):
                raise SystemExit("stopped after saving the journal")
            return real_unlink(path, *a, **k)

        with mock.patch.object(ds.os, "unlink", stop_before_removing), self.assertRaises(SystemExit):
            self.run_seal(fake.url, "2026-11-06T01:40:00Z")
        self.assertTrue(os.path.exists(pending))
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T02:40:00Z"), 0, self.log)
        self.assertFalse(os.path.exists(pending))
        self.assertEqual([(e["code"], e["date"]) for e in self.journal_lines()], sealed)
        self.assertEqual(self.events(), sealed)

    def test_clock_stepped_back(self):
        """Events stay in order after the clock goes back between runs: never dated before the newest one."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T05:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T03:40:00Z", stamp=True), 0, self.log)
        self.assertIn("is behind the journal's newest event", self.log)
        self.assertEqual(self.index()["log"], [
            {"at": "2026-11-05T05:40:00Z", "code": "sealed", "date": "2026-11-04"},
            {"at": "2026-11-05T05:40:00Z", "code": "stamped", "date": "2026-11-04"}])
        self.check()
        self.assertEqual([e["at"] for e in self.journal_lines()], ["2026-11-05T05:40:00Z"] * 2)

    def test_an_event_out_of_order_is_not_the_jobs(self):
        os.makedirs(self.state)
        a, b = self.event(5), self.event(1)  # b is older than a
        with open(os.path.join(self.state, ds.JOURNAL_NAME), "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(a) + "\n" + json.dumps(b) + "\n")
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 1, self.log)
        self.assertEqual(self.index()["last_error"]["code"], "write_failed")
        self.assertEqual(self.journal_lines()[0], a)
        self.assertEqual(len(self.journal_lines()), 2)
        self.check()


# ---------------------------------------------------------------------------------------------------------------
# anchors.json unreadable: nothing is invented, and the trim and the index still run


class State(Case):
    def test_unreadable_state_keeps_what_the_index_said(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0)
        self.write("day-2026-11-04.json", self.read("day-2026-11-04.json").replace(b'"invalid":0', b'"invalid":1'))
        self.assertEqual(self.run_seal(fake.url, "2026-11-06T01:40:00Z", stamp=True), 1, self.log)
        before = self.index()["days"]
        self.assertEqual([d["intact"] for d in before], [False, True])
        for broken in (b"{", b"[" * 200000, json.dumps({"v": 1, "days": []}).encode()):
            with self.subTest(broken=broken[:10]):
                with open(os.path.join(self.state, "anchors.json"), "wb") as f:
                    f.write(broken)
                self.assertEqual(self.run_seal(fake.url, "2026-11-06T02:40:00Z", stamp=True), 1, self.log)
                index = self.index()
                self.assertEqual(index["last_error"]["code"], "data_missing")
                self.assertEqual(index["updated"], "2026-11-06T02:40:00Z")
                self.assertEqual([(d["intact"], d["anchor"], d["sealed"]) for d in index["days"]],
                                 [(d["intact"], d["anchor"], d["sealed"]) for d in before])
                self.assertEqual(index["days"][0]["day"], before[0]["day"])

    def test_unreadable_state_and_no_earlier_index(self):
        """A day the previous index did not list is not called intact while the state cannot be read."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0)
        os.unlink(os.path.join(self.data, "index.json"))
        with open(os.path.join(self.state, "anchors.json"), "w") as f:
            f.write("{")
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z"), 1, self.log)
        self.assertEqual([d["intact"] for d in self.index()["days"]], [False])

    def test_deeply_nested_state_still_trims(self):
        """json raises RecursionError on deep nesting; it was once outside every handler, so no run trimmed."""
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0)
        with open(os.path.join(self.state, "anchors.json"), "w") as f:
            f.write("[" * 200000)
        self.assertEqual(self.run_seal(fake.url, "2026-11-11T18:00:00Z"), 1, self.log)
        self.assertNotIn("receipts-2026-11-04.json", self.files())
        index = self.index()
        self.assertEqual((index["updated"], index["last_error"]["code"]), ("2026-11-11T18:00:00Z", "data_missing"))
        self.assertEqual(self.events()[-1], ("receipts_trimmed", "2026-11-04"))


# ---------------------------------------------------------------------------------------------------------------
# Bitcoin attestations: several of them, and a mismatch that stays reported


@unittest.skipUnless(ds.OTS_LIB, "needs the opentimestamps library (the venv)")
class Attestations(Case):
    def anchored(self, blocks, heights="100,200"):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0)
        good = hashlib.sha256(self.read("day-2026-11-04.json")).digest()[::-1].hex()
        explorer = FakeExplorer(blocks={h: (good if root == "good" else root) for h, root in blocks.items()})
        self.fakes.append(explorer)
        os.environ["FAKE_OTS_MODE"] = "bitcoin"
        os.environ["FAKE_OTS_HEIGHTS"] = heights
        return fake, explorer, good

    def run_at(self, fake, explorer, now):
        code = self.run_seal(fake.url, now, "--explorers", explorer.url, "--explorer-timeout", "1", stamp=True)
        return code, self.index()["days"][0]["anchor"]

    def test_lowest_attestation_contradicted_the_next_confirmed(self):
        fake, explorer, _ = self.anchored({100: "cd" * 32, 200: "good"})
        code, anchor = self.run_at(fake, explorer, "2026-11-05T05:40:00Z")
        self.assertEqual(code, 0, self.log)
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"]), ("bitcoin", 200, True))
        self.assertIsNone(self.index()["last_error"])
        self.assertEqual([c for c, _ in self.events()], ["sealed", "stamped", "anchored", "checked"])
        self.check()

    def test_mismatch_stays_reported_until_a_confirmation(self):
        fake, explorer, good = self.anchored({100: "cd" * 32, 200: "cd" * 32})
        code, anchor = self.run_at(fake, explorer, "2026-11-05T05:40:00Z")
        self.assertEqual((code, anchor["state"], anchor["block"]), (0, "mismatch", 100))
        self.assertEqual(self.index()["last_error"]["code"], "anchor_mismatch")
        hits = explorer.hits
        # The next hour: checked again, still reported, journaled once.
        code, anchor = self.run_at(fake, explorer, "2026-11-05T06:40:00Z")
        self.assertEqual(anchor["state"], "mismatch")
        self.assertGreater(explorer.hits, hits)
        self.assertEqual(self.index()["last_error"]["code"], "anchor_mismatch")
        # An outage clears nothing.
        explorer.mode = "error"
        code, anchor = self.run_at(fake, explorer, "2026-11-05T07:40:00Z")
        self.assertEqual(anchor["state"], "mismatch")
        self.assertEqual(self.index()["last_error"]["code"], "anchor_mismatch")
        # --no-stamp runs (no explorer asked) keep reporting it too.
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T07:50:00Z"), 0, self.log)
        self.assertEqual(self.index()["last_error"]["code"], "anchor_mismatch")
        # A confirmation does.
        explorer.mode = "agree"
        explorer.blocks[200] = good
        code, anchor = self.run_at(fake, explorer, "2026-11-05T08:40:00Z")
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"]), ("bitcoin", 200, True))
        self.assertIsNone(self.index()["last_error"])
        self.assertEqual([c for c, _ in self.events()], ["sealed", "stamped", "anchored", "mismatch", "checked"])

    def test_explorers_silent_on_the_lowest(self):
        """No answer for the lowest attestation decides nothing: bitcoin, not checked, asked again next run."""
        fake, explorer, _ = self.anchored({200: "good"}, heights="100,200")
        code, anchor = self.run_at(fake, explorer, "2026-11-05T05:40:00Z")
        self.assertEqual((code, anchor["state"], anchor["block"], anchor["checked"]), (0, "bitcoin", 100, False))
        self.assertIsNone(self.index()["last_error"])

    def test_first_index_keeps_a_standing_mismatch(self):
        """The index written before the OpenTimestamps work already shows a standing anchor_mismatch."""
        fake, explorer, _ = self.anchored({100: "cd" * 32, 200: "cd" * 32})
        self.assertEqual(self.run_at(fake, explorer, "2026-11-05T05:40:00Z")[1]["state"], "mismatch")
        seen = {}

        def stamp(run):
            seen["last_error"] = json.loads(self.read("index.json"))["last_error"]

        with mock.patch.object(ds.Run, "stamp", autospec=True, side_effect=stamp):
            self.run_at(fake, explorer, "2026-11-05T06:40:00Z")
        self.assertEqual(seen["last_error"], {"at": "2026-11-05T06:40:00Z", "code": "anchor_mismatch",
                                              "date": "2026-11-04"})

    def test_mismatch_recovers_through_another_calendar(self):
        """The first calendar's attestation is contradicted while the others are not ready yet. 0.7.2 would never ask
        them again (the timestamp is "complete"); the mismatch day's upgrade asks every calendar (ASK_ALL_ENV), so the
        next one's attestation arrives and is confirmed. The fake client refuses a complete file without it."""
        fake, explorer, _ = self.anchored({100: "cd" * 32, 200: "good"}, heights="100")
        code, anchor = self.run_at(fake, explorer, "2026-11-05T05:40:00Z")
        self.assertEqual((anchor["state"], anchor["block"]), ("mismatch", 100))
        os.environ["FAKE_OTS_HEIGHTS"] = "100,200"  # the second calendar is ready an hour later
        code, anchor = self.run_at(fake, explorer, "2026-11-05T06:40:00Z")
        self.assertEqual(code, 0, self.log)
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"]), ("bitcoin", 200, True))
        self.assertIsNone(self.index()["last_error"])
        self.assertEqual([c for c, _ in self.events()], ["sealed", "stamped", "anchored", "mismatch", "checked"])

    def test_deleted_ots_on_a_checked_day(self):
        """A confirmed day loses its .ots: data_missing, the confirmed block kept on record, no second stamp."""
        fake, explorer, _ = self.anchored({921034: "good"}, heights="921034")
        code, anchor = self.run_at(fake, explorer, "2026-11-05T05:40:00Z")
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"]), ("bitcoin", 921034, True))
        os.unlink(os.path.join(self.data, "day-2026-11-04.json.ots"))
        code, anchor = self.run_at(fake, explorer, "2026-11-05T06:40:00Z")
        self.assertEqual((code, anchor["state"], anchor["block"], anchor["checked"]), (1, "bitcoin", 921034, True))
        self.assertEqual(self.index()["last_error"]["code"], "data_missing")
        self.assertNotIn("day-2026-11-04.json.ots", self.files())
        self.assertEqual([c for c, _ in self.events()], ["sealed", "stamped", "anchored", "checked"])


# ---------------------------------------------------------------------------------------------------------------
# The calendar patch the real ots client runs with (OTS_PATCH)


@unittest.skipUnless(ds.OTS_LIB, "needs the opentimestamps library (the venv)")
class CalendarTimeout(unittest.TestCase):
    def setUp(self):
        self.fakes = []
        self.tmp = tempfile.mkdtemp(prefix="seal-cal-")

    def tearDown(self):
        for f in self.fakes:
            f.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def calendar(self, mode):
        fake = FakeCalendar(mode)
        self.fakes.append(fake)
        return fake

    def test_hanging_and_odd_calendars_become_url_errors(self):
        import opentimestamps.calendar as cal

        original = cal.RemoteCalendar.get_timestamp
        namespace = {}
        exec(ds.OTS_PATCH, namespace)
        namespace["bound_calendars"](1)
        try:
            started = time.monotonic()
            with self.assertRaises(urllib.error.URLError):
                cal.RemoteCalendar(self.calendar("stall").url).get_timestamp(b"\x01" * 32)
            self.assertLess(time.monotonic() - started, 10)
            with self.assertRaises(urllib.error.URLError):
                cal.RemoteCalendar(self.calendar("garbage").url).get_timestamp(b"\x01" * 32)
            with self.assertRaises(cal.CommitmentNotFoundError):
                cal.RemoteCalendar(self.calendar("missing").url).get_timestamp(b"\x01" * 32)
            stamp = cal.RemoteCalendar(self.calendar("bitcoin").url).get_timestamp(b"\x01" * 32)
            self.assertEqual(len(list(stamp.all_attestations())), 1)
        finally:
            cal.RemoteCalendar.get_timestamp = original

    def client(self, path, *calendars, ask_all=False):
        """The real client, run as demo-seal runs it (ds.ots_script, with a 1 s calendar timeout here)."""
        env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower() and k != ds.ASK_ALL_ENV}
        if ask_all:
            env[ds.ASK_ALL_ENV] = "1"
        args = [a for url in calendars for a in ("-l", url)]
        return subprocess.run([sys.executable, "-I", "-c", WIN_FIX + ds.ots_script(1), "--cache",
                               os.path.join(self.tmp, "cache"), *args, "upgrade", path],
                              capture_output=True, text=True, timeout=60, env=env, cwd=self.tmp)

    @unittest.skipUnless(importlib.util.find_spec("otsclient"), "needs the ots client (the venv)")
    def test_upgrade_goes_on_past_a_hanging_calendar(self):
        """A .ots whose two pending calendars are local fakes: one never answers in time, the other has the Bitcoin
        attestation. Without the patch the client waits on the first for good (demo-seal kills it at 120 s and the
        day stays pending)."""
        stall, good = self.calendar("stall"), self.calendar("bitcoin")
        digest = hashlib.sha256(b"a day file\n").digest()
        path = os.path.join(self.tmp, "day.json.ots")
        with open(path, "wb") as f:
            f.write(ots_file(digest, pending_att(stall.url), pending_att(good.url)))
        started = time.monotonic()
        res = self.client(path, stall.url, good.url)
        self.assertLess(time.monotonic() - started, 20, res.stdout + res.stderr)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        with open(path, "rb") as f:
            self.assertEqual(ds.bitcoin_attestations(f.read()),
                             [(921034, hashlib.sha256(digest).digest()[::-1].hex())])

    @unittest.skipUnless(importlib.util.find_spec("otsclient"), "needs the ots client (the venv)")
    def test_mismatch_day_asks_the_other_calendars(self):
        """A .ots with one Bitcoin attestation and a pending one: 0.7.2 calls it complete and asks no calendar, so the
        pending calendar's attestation is never collected. With ASK_ALL_ENV (set for a mismatch day) it is."""
        good = self.calendar("bitcoin")
        digest = hashlib.sha256(b"a day file\n").digest()
        path = os.path.join(self.tmp, "day.json.ots")
        with open(path, "wb") as f:
            f.write(ots_file(digest, bitcoin_att(100), pending_att(good.url)))
        res = self.client(path, good.url)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)  # "Success! Timestamp complete"
        with open(path, "rb") as f:
            self.assertEqual([h for h, _ in ds.bitcoin_attestations(f.read())], [100])
        res = self.client(path, good.url, ask_all=True)
        with open(path, "rb") as f:
            self.assertEqual([h for h, _ in ds.bitcoin_attestations(f.read())], [100, 921034],
                             res.stdout + res.stderr)


class DeployGate(unittest.TestCase):
    def test_the_library_is_there_when_required(self):
        """deploy.sh runs this suite with DEMO_SEAL_REQUIRE_OTS=1, so the tests that need the opentimestamps library
        or the ots client can never be skipped there (the POSIX file-mode test runs only on Linux)."""
        if os.environ.get("DEMO_SEAL_REQUIRE_OTS") == "1":
            self.assertTrue(ds.OTS_LIB, "the opentimestamps library is not importable: run the suite with .venv-ots")
            self.assertIsNotNone(importlib.util.find_spec("otsclient"),
                                 "the ots client is not installed: run the suite with .venv-ots")


# ---------------------------------------------------------------------------------------------------------------
# OpenTimestamps with a fake client


class Stamping(Case):
    def sealed(self):
        fake = self.n8n({"2026-11-04": DAY1})
        return fake

    def test_stamp_ok(self):
        fake = self.sealed()
        code = self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True)
        self.assertEqual(code, 0, self.log)
        ots = self.read("day-2026-11-04.json.ots")
        self.assertEqual(ds.ots_digest(ots), hashlib.sha256(self.read("day-2026-11-04.json")).digest())
        entry = self.index()["days"][0]
        self.assertEqual(entry["files"]["ots"], "day-2026-11-04.json.ots")
        self.assertEqual((entry["anchor"]["state"], entry["anchor"]["stamped"]), ("pending", "2026-11-05T00:40:00Z"))
        self.assertEqual(os.listdir(os.path.join(self.state, "work")).count("day-2026-11-04.json.ots.bak"), 0)

    def test_ots_killed_at_its_timeout(self):
        fake = self.sealed()
        os.environ["FAKE_OTS_MODE"] = "sleep"
        started = time.monotonic()
        code = self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True)
        self.assertLess(time.monotonic() - started, 20)
        self.assertEqual(code, 0, self.log)
        self.assertIn("killed", self.log)
        entry = self.index()["days"][0]
        self.assertEqual((entry["anchor"]["state"], entry["files"]["ots"]), ("none", None))
        self.assertEqual(self.index()["last_error"]["code"], "stamp_failed")

    def test_calendars_down(self):
        fake = self.sealed()
        os.environ["FAKE_OTS_MODE"] = "fail"
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0)
        self.assertNotIn("day-2026-11-04.json.ots", self.files())
        os.environ["FAKE_OTS_MODE"] = "ok"
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 0, self.log)
        self.assertIn("day-2026-11-04.json.ots", self.files())

    def test_leftover_file_in_work(self):
        fake = self.sealed()
        os.makedirs(os.path.join(self.state, "work"))
        with open(os.path.join(self.state, "work", "day-2026-11-04.json.ots"), "wb") as f:
            f.write(b"left by a killed run")
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0,
                         self.log)
        self.assertIn("day-2026-11-04.json.ots", self.files())

    def test_a_ots_that_appears_is_not_adopted(self):
        """A .ots that appears between the stamp's check and its link (under the lock, so not the job's) is left as
        it is and the day is marked changed, whether it is for this day file or not. A run that stopped after its
        own link is told apart by the state (CrashWindows), not by guessing."""
        for planted in ("for this file", "for another file"):
            with self.subTest(planted=planted):
                self.tearDown()
                self.setUp()
                fake = self.sealed()
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0)
                day_digest = hashlib.sha256(self.read("day-2026-11-04.json")).digest()
                data = ots_file(day_digest if planted == "for this file" else b"\x00" * 32,
                                pending_att("https://elsewhere.example"))
                real = ds.create_file

                def create(folder, name, payload):
                    if name.endswith(".ots"):
                        self.write(name, data)
                    return real(folder, name, payload)

                with mock.patch.object(ds, "create_file", create):
                    self.assertEqual(self.run_seal(fake.url, "2026-11-05T01:40:00Z", stamp=True), 1, self.log)
                self.assertEqual(self.read("day-2026-11-04.json.ots"), data)
                index = self.index()
                self.assertEqual((index["last_error"]["code"], index["days"][0]["intact"]), ("day_changed", False))
                self.assertEqual(index["days"][0]["anchor"]["state"], "none")
                self.assertEqual(self.events(), [("sealed", "2026-11-04"), ("day_changed", "2026-11-04")])

    def bitcoin_run(self, explorer_modes):
        fake = self.sealed()
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0)
        digest = hashlib.sha256(self.read("day-2026-11-04.json")).digest()
        explorers = [FakeExplorer(digest[::-1].hex(), 921034, m) for m in explorer_modes]
        self.fakes.extend(explorers)
        os.environ["FAKE_OTS_MODE"] = "bitcoin"
        code = self.run_seal(fake.url, "2026-11-05T05:40:00Z", "--explorers", ",".join(e.url for e in explorers),
                             "--explorer-timeout", "1", stamp=True)
        return code, self.index()["days"][0]["anchor"], explorers

    @unittest.skipUnless(ds.OTS_LIB, "needs the opentimestamps library (the venv)")
    def test_bitcoin_confirmed(self):
        code, anchor, _ = self.bitcoin_run(["agree", "error"])
        self.assertEqual(code, 0, self.log)
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"]), ("bitcoin", 921034, True))
        self.assertEqual(anchor["block_time"], "2025-11-05T05:12:44Z")
        self.assertFalse(os.path.exists(os.path.join(self.state, "work", "day-2026-11-04.json.ots.bak")))
        self.check()

    @unittest.skipUnless(ds.OTS_LIB, "needs the opentimestamps library (the venv)")
    def test_explorer_disagrees(self):
        code, anchor, _ = self.bitcoin_run(["agree", "disagree"])
        self.assertEqual(anchor["state"], "mismatch")
        self.assertEqual(self.index()["last_error"]["code"], "anchor_mismatch")

    @unittest.skipUnless(ds.OTS_LIB, "needs the opentimestamps library (the venv)")
    def test_explorer_timeout_is_not_a_disagreement(self):
        code, anchor, _ = self.bitcoin_run(["slow", "error"])
        self.assertEqual(code, 0, self.log)
        self.assertEqual((anchor["state"], anchor["checked"]), ("bitcoin", False))
        self.assertIsNone(self.index()["last_error"])


# ---------------------------------------------------------------------------------------------------------------
# Nothing keeps the trim and the index from running (a receipt may not stay public past 168 hours)


class AlwaysTrims(Case):
    LATER = "2026-11-11T18:00:00Z"  # both receipts of the 4th (09:12 and 17:40) are past 168 hours

    def sealed_and_stamped(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04", stamp=True), 0,
                         self.log)
        self.assertIn("receipts-2026-11-04.json", self.files())
        self.assertIn("day-2026-11-04.json.ots", self.files())
        # No later day gets sealed: the stubbed OTS_LIB would make the stdlib run refuse new stamps (no library to
        # parse them), and the 4th alone is what these tests are about.
        fake.override["2026-11-05"] = (409, {"ok": False, "error": "day_not_over"})
        return fake

    def test_odd_explorer_timestamps(self):
        """Explorers that agree on the Merkle root but give a huge, a float or a millisecond timestamp: before the
        fix the conversion raised OverflowError or ValueError on Linux (OSError on Windows), outside every handler,
        so each hourly run skipped the trim and the index. Stubs the attestation, so it runs without the venv too."""
        fake = self.sealed_and_stamped()
        merkle = "ef" * 32
        explorers = [FakeExplorer(merkle, 921034, "agree", ts) for ts in (10**20, 1.7e12, 1762319564000)]
        self.fakes.extend(explorers)
        # ots_ok is stubbed too: without the library the stubbed OTS_LIB would make the tripwire call the .ots broken.
        with mock.patch.object(ds, "OTS_LIB", True), mock.patch.object(ds, "ots_ok", lambda data, day: True), \
                mock.patch.object(ds, "bitcoin_attestations", lambda data: [(921034, merkle)]):
            code = self.run_seal(fake.url, self.LATER, "--explorers", ",".join(e.url for e in explorers),
                                 "--explorer-timeout", "2", stamp=True)
        self.assertEqual(code, 0, self.log)
        self.assertTrue(all(e.hits for e in explorers))
        self.assertNotIn("receipts-2026-11-04.json", self.files())
        index = self.index()
        self.assertEqual(index["updated"], self.LATER)
        self.assertIsNone(index["last_error"])
        anchor = index["days"][0]["anchor"]
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"], anchor["block_time"]),
                         ("bitcoin", 921034, True, None))

    def test_a_step_that_raises(self):
        """Any unforeseen exception in seal, stamp or upgrade is recorded as run_failed (exit 1); the trim and the
        index still run."""
        for name in ("tripwire_day", "seal", "stamp", "upgrade_day", "check_explorers"):
            with self.subTest(step=name):
                self.tearDown()
                self.setUp()
                fake = self.sealed_and_stamped()
                if name == "check_explorers":  # reached only through an attestation
                    attest = mock.patch.object(ds, "bitcoin_attestations", lambda data: [(921034, "ef" * 32)])
                    lib = mock.patch.object(ds, "OTS_LIB", True)
                    ok = mock.patch.object(ds, "ots_ok", lambda data, day: True)
                else:
                    attest = lib = ok = contextlib.nullcontext()
                with attest, lib, ok, mock.patch.object(ds.Run, name, side_effect=RuntimeError("unforeseen")):
                    code = self.run_seal(fake.url, self.LATER, stamp=True)
                self.assertEqual(code, 1, self.log)
                self.assertIn("RuntimeError: unforeseen", self.log)
                self.assertNotIn("receipts-2026-11-04.json", self.files())
                index = self.index()
                self.assertEqual(index["updated"], self.LATER)
                self.assertEqual(index["last_error"]["code"], "run_failed")
                self.assertIsNone(index["days"][0]["files"]["receipts"])

    def test_anchored_is_journaled_once_while_the_explorer_step_raises(self):
        fake = self.sealed_and_stamped()
        with mock.patch.object(ds, "OTS_LIB", True), mock.patch.object(ds, "ots_ok", lambda data, day: True), \
                mock.patch.object(ds, "bitcoin_attestations", lambda data: [(921034, "ef" * 32)]), \
                mock.patch.object(ds.Run, "check_explorers", side_effect=RuntimeError("unforeseen")):
            for hour in (5, 6, 7):
                self.assertEqual(self.run_seal(fake.url, "2026-11-05T%02d:40:00Z" % hour, stamp=True), 1, self.log)
        self.assertEqual([c for c, _ in self.events()], ["sealed", "stamped", "anchored"])
        anchor = self.index()["days"][0]["anchor"]
        self.assertEqual((anchor["state"], anchor["block"], anchor["checked"]), ("bitcoin", 921034, False))

    def test_receipts_file_that_cannot_be_rewritten_goes(self):
        fake = self.n8n({"2026-11-04": DAY1})
        self.assertEqual(self.run_seal(fake.url, "2026-11-05T00:40:00Z", "--genesis", "2026-11-04"), 0, self.log)
        real = ds.replace_file

        def failing(folder, name, data, mode=0o644):
            if name.startswith("receipts-"):
                raise OSError(28, "No space left on device")
            return real(folder, name, data, mode)

        # 2026-11-11 17:00 UTC: receipt 41 is past 168 hours, 42 is not, so the file would be rewritten.
        with mock.patch.object(ds, "replace_file", failing):
            self.assertEqual(self.run_seal(fake.url, "2026-11-11T17:00:00Z"), 1, self.log)
        self.assertNotIn("receipts-2026-11-04.json", self.files())
        self.assertIn("could not be rewritten", self.log)
        self.assertEqual(self.index()["last_error"]["code"], "write_failed")
        self.assertIn(("receipts_removed", "2026-11-04"), self.events())


# ---------------------------------------------------------------------------------------------------------------
# --check and the committed fixture (the page's tests use the same files)


class Folder(Case):
    def test_fixture_is_reproducible(self):
        out = os.path.join(self.tmp, "sample")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ds.main(["--sample", out, "--no-stamp", "--now", "2026-11-07T01:00:00Z"]), 0)
        made = sorted(os.listdir(os.path.join(out, "data")))
        self.assertEqual(made, sorted(os.listdir(FIXTURE)))
        for name in made:
            with open(os.path.join(out, "data", name), "rb") as a, open(os.path.join(FIXTURE, name), "rb") as b:
                self.assertEqual(a.read(), b.read(), name)
        with open(os.path.join(FIXTURE, "day-2026-11-04.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["root"], "053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60")

    def test_check_finds_changes(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ds.check_folder(FIXTURE), 0)
        work = os.path.join(self.tmp, "copy")
        for change in ("receipt", "day", "gap"):
            shutil.rmtree(work, ignore_errors=True)
            shutil.copytree(FIXTURE, work)
            if change == "receipt":
                p = os.path.join(work, "receipts-2026-11-06.json")
                with open(p, encoding="utf-8") as f:
                    text = f.read()
                with open(p, "w", encoding="utf-8") as f:
                    f.write(text.replace('"priority":"vysoka"', '"priority":"nizka"', 1))
            elif change == "day":
                p = os.path.join(work, "day-2026-11-05.json")
                with open(p, "rb") as f:
                    text = f.read()
                with open(p, "wb") as f:
                    f.write(text.replace(b"\n", b" \n"))
            else:
                os.unlink(os.path.join(work, "day-2026-11-05.json"))
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(ds.check_folder(work), 1, change)


if __name__ == "__main__":
    unittest.main()
