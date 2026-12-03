"""Tests for server/shield/server.py: the API v1 shapes, the restore policy, the reply draft markers, both languages'
stand-ins, the limits and their fixed error codes, the log, the binding rules, the start-up hash check and the
worker's 2 s kill. Every service here runs with the production flags (python -X utf8 -B -I) on a free port.
Every name, number and address in this file is made up.

    python -X utf8 -B -m unittest discover -s server/shield/tests
"""

from __future__ import annotations

import http.client
import importlib.util
import json
import os
import py_compile
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import unittest
from pathlib import Path

SHIELD = Path(__file__).resolve().parents[1]
SERVER = SHIELD / "server.py"
ROOT = SHIELD.parents[1]
VENDOR = SHIELD / "vendor"
PRODUCTION = [sys.executable, "-X", "utf8", "-B", "-I"]
SOURCE = json.loads((SHIELD / "SOURCE.json").read_text(encoding="utf-8"))
FILTER = SOURCE["filter"]


def load_server():
    """server.py as a module, for its pure parts (importing it starts nothing and imports no filter)."""
    spec = importlib.util.spec_from_file_location("shield_server_under_test", SERVER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


S = load_server()


def vendored_labels() -> dict[str, dict[str, str]]:
    """{lang: {kind: label}} read with the vendored filter, in a child with the production flags."""
    code = (
        "import json, sys; sys.path.insert(0, sys.argv[1]); from assistant.lang import get; "
        "print(json.dumps({c: get(c).sensitive.labels for c in ('cs', 'en')}))"
    )
    out = subprocess.run([*PRODUCTION, "-c", code, str(VENDOR)], capture_output=True, text=True, encoding="utf-8", check=True)
    return json.loads(out.stdout)


class scratch:
    """A temporary folder. Removal is retried for a few seconds: on Windows a stopped service's worker sees the end
    of its input and exits a moment after the service, and a running process keeps its files in use."""

    def __enter__(self) -> Path:
        self.path = Path(tempfile.mkdtemp(prefix="shield-test-"))
        return self.path

    def __exit__(self, *_exc) -> None:
        deadline = time.monotonic() + 10
        while True:
            try:
                shutil.rmtree(self.path)
                return
            except FileNotFoundError:
                return
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.1)


class Service:
    """server.py started with the production flags and --port 0; its log collected from stderr."""

    def __init__(self, *extra: str, script: Path = SERVER, cwd: Path = ROOT, wait: bool = True):
        self.command = [*PRODUCTION, str(script), "--port", "0", *extra]
        self.proc = subprocess.Popen(self.command, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.PIPE)
        self.lines: list[str] = []
        self.port = None
        self.listening = threading.Event()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        if wait and not self.listening.wait(30):
            self.stop()
            raise AssertionError("the service did not start:\n" + self.log())

    def _read(self) -> None:
        for raw in iter(self.proc.stderr.readline, b""):
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            self.lines.append(line)
            found = re.search(r"listening on http://127\.0\.0\.1:(\d+),", line)
            if found:
                self.port = int(found.group(1))
                self.listening.set()

    def log(self) -> str:
        return "\n".join(self.lines)

    def stop(self) -> str:
        if self.proc.poll() is None:
            self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=10)
        self.reader.join(timeout=10)
        self.proc.stderr.close()
        return self.log()

    def exited(self, timeout: float = 30):
        """The exit code, or None (and the service stopped) when it is still running after `timeout`."""
        try:
            code = self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.stop()
            return None
        self.reader.join(timeout=10)
        self.proc.stderr.close()
        return code

    def call(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None, timeout: float = 15):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.putrequest(method, path, skip_accept_encoding=True)
            for key, value in (headers or {}).items():
                conn.putheader(key, value)
            conn.endheaders()
            if body:
                conn.send(body)
            response = conn.getresponse()
            data = response.read()
            return response.status, data, response
        finally:
            conn.close()

    def post(self, path: str, payload, raw: bytes | None = None, content_type: str = "application/json"):
        body = raw if raw is not None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        status, data, response = self.call("POST", path, body, {"Content-Type": content_type, "Content-Length": str(len(body))})
        return status, (json.loads(data) if data else None), response

    def hide(self, lang: str, text: str):
        status, body, _ = self.post("/v1/hide", {"v": 1, "lang": lang, "text": text})
        return status, body

    def restore(self, lang: str, held: dict, values: dict):
        status, body, _ = self.post("/v1/restore", {"v": 1, "lang": lang, "held": held, "values": values})
        return status, body


def make_folder_link(target: Path, link: Path) -> None:
    """A link to a folder: a junction on Windows (no special rights needed), a symbolic link elsewhere."""
    if os.name == "nt":
        import _winapi

        _winapi.CreateJunction(str(target), str(link))
    else:
        os.symlink(target, link, target_is_directory=True)


def _quietly(call, *args) -> None:
    try:
        call(*args)
    except (OSError, http.client.HTTPException):
        pass


def _kernel32():
    import ctypes
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k.CreateToolhelp32Snapshot.argtypes = (wintypes.DWORD, wintypes.DWORD)
    k.Process32FirstW.argtypes = k.Process32NextW.argtypes = (wintypes.HANDLE, ctypes.c_void_p)
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    k.WaitForSingleObject.restype = wintypes.DWORD
    k.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    k.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
    k.CloseHandle.argtypes = (wintypes.HANDLE,)
    return ctypes, wintypes, k


def windows_children(parent: int) -> list[int]:
    """The python processes whose parent is `parent` (a Toolhelp snapshot)."""
    ctypes, wintypes, k = _kernel32()

    class Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD), ("szExeFile", ctypes.c_wchar * 260)]

    snapshot = k.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    entry = Entry()
    entry.dwSize = ctypes.sizeof(Entry)
    children = []
    try:
        more = k.Process32FirstW(snapshot, ctypes.byref(entry))
        while more:
            if entry.th32ParentProcessID == parent and entry.szExeFile.lower() == Path(sys.executable).name.lower():
                children.append(entry.th32ProcessID)
            more = k.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        k.CloseHandle(snapshot)
    return children


def windows_open(pid: int):
    _, _, k = _kernel32()
    handle = k.OpenProcess(0x00100000 | 0x0001, False, pid)  # SYNCHRONIZE | PROCESS_TERMINATE
    if not handle:
        raise AssertionError(f"cannot open process {pid}")
    return handle


def windows_ended(handle, seconds: float) -> bool:
    """Whether the process ends within `seconds`; one still running is ended here, so no test leaves it behind."""
    _, _, k = _kernel32()
    ended = k.WaitForSingleObject(handle, int(seconds * 1000)) == 0
    if not ended:
        k.TerminateProcess(handle, 1)
    return ended


def windows_close(handle) -> None:
    _kernel32()[2].CloseHandle(handle)


# Made-up messages. CS: a name, a phone, a password, a card and a health detail; EN the same in English.
CS_MESSAGE = ("Dobrý den, jmenuji se Jana Testová, telefon 777 123 456. Heslo k účtu je ModrySlon42. "
              "Platba proběhla kartou 4111 1111 1111 1111. Po operaci kyčle nemohu chodit.")
EN_MESSAGE = ("Hello, my name is John Example, phone 020 7946 0000. My password is BlueFox77 and my card "
              "4111 1111 1111 1111. I have diabetes.")


def token_of(held: dict, value_part: str) -> str:
    for token, value in held.items():
        if value_part in value:
            return token
    raise AssertionError(f"no stand-in holds {value_part!r}: {held}")


class ServiceTest(unittest.TestCase):
    service: Service

    @classmethod
    def setUpClass(cls):
        cls.service = Service()

    @classmethod
    def tearDownClass(cls):
        cls.service.stop()

    # --- shapes and the round trip ----------------------------------------------------------------------------------

    def test_health(self):
        status, data, response = self.service.call("GET", "/v1/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data), {"v": 1, "filter": FILTER})
        self.assertEqual(response.getheader("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(response.getheader("Cache-Control"), "no-store")

    def test_hide_shape_and_kinds(self):
        status, body = self.service.hide("cs", "Jmenuji se Petr Zkušební, e-mail petr.zkusebni@example.com, "
                                               "tel. 602 111 333, účet 123456789/0100.")
        self.assertEqual(status, 200)
        self.assertEqual(list(body), ["v", "lang", "text", "held", "kinds", "filter"])
        self.assertEqual((body["v"], body["lang"], body["filter"]), (1, "cs", FILTER))
        self.assertEqual(body["kinds"], ["account", "email", "name", "phone"])
        self.assertEqual(sorted(body["held"].values()), sorted(["Petr Zkušební", "petr.zkusebni@example.com", "602 111 333", "123456789/0100"]))
        for token, value in body["held"].items():
            self.assertRegex(token, r"^\[[^\[\]]+ [A-Z]\]$")
            self.assertNotIn(value, body["text"])
            self.assertIn(token, body["text"])

    def test_hide_nothing_found(self):
        text = "Dobrý den, máte otevřeno i v sobotu?"
        status, body = self.service.hide("cs", text)
        self.assertEqual(status, 200)
        self.assertEqual((body["text"], body["held"], body["kinds"]), (text, {}, []))

    def test_hide_is_nfc(self):
        decomposed = unicodedata.normalize("NFD", "Dobrý den, žádám o nabídku.")
        status, body = self.service.hide("cs", decomposed)
        self.assertEqual(status, 200)
        self.assertEqual(body["text"], unicodedata.normalize("NFC", decomposed))

    def test_round_trip(self):
        text = "Dobrý den, jmenuji se Jana Testová, volejte 777 123 456 nebo pište na jana.testova@example.com."
        status, hidden = self.service.hide("cs", text)
        self.assertEqual(status, 200)
        self.assertEqual(len(hidden["held"]), 3)
        status, body = self.service.restore("cs", hidden["held"], {"summary": hidden["text"], "reply_draft": "Děkujeme."})
        self.assertEqual(status, 200)
        self.assertEqual(list(body), ["v", "values", "leftover", "kept", "draft_removed", "filter"])
        self.assertEqual(body["values"], {"summary": text, "reply_draft": "Děkujeme."})
        self.assertEqual(body["leftover"], {"summary": False, "reply_draft": False})
        self.assertEqual((body["kept"], body["draft_removed"], body["filter"]), ([], 0, FILTER))

    def test_known_repeat_is_hidden(self):
        # A detail found once is hidden wherever it stands again, cue or no cue (review point 14): only the first
        # password has its cue, so without known=found(...) the repeat would reach Claude as typed.
        for lang, text, secret in (("cs", "Heslo: Slon4242. Opakuji Slon4242.", "Slon4242"),
                                   ("en", "My password is Fox7777, again Fox7777.", "Fox7777")):
            with self.subTest(lang=lang):
                status, body = self.service.hide(lang, text)
                self.assertEqual(status, 200)
                self.assertNotIn(secret, body["text"])
                self.assertEqual(body["kinds"], ["secret"])
                self.assertEqual(len(body["held"]), 2)
                for value in body["held"].values():
                    self.assertIn(secret, value)
                    self.assertNotIn(value, body["text"])

    # --- the restore policy (decision 6) ----------------------------------------------------------------------------

    def test_policy_table_names_every_kind(self):
        labels = vendored_labels()
        kinds = set(labels["cs"]) | set(labels["en"])
        self.assertEqual(kinds - set(S.POLICY), set(), "every kind the filter gives needs a row in POLICY")
        self.assertEqual({k for k, (summary, _) in S.POLICY.items() if summary == "restore"},
                         {"name", "email", "phone", "address", "location", "reference"})
        self.assertEqual({draft for _, draft in S.POLICY.values()}, {"marker"})
        self.assertEqual(S.DRAFT_MARKER, {"cs": "(vynecháno)", "en": "(left out)"})

    def check_policy(self, lang: str, message: str, name: str, phone: str):
        status, hidden = self.service.hide(lang, message)
        self.assertEqual(status, 200)
        self.assertTrue({"name", "phone", "secret", "card", "health"} <= set(hidden["kinds"]), hidden["kinds"])
        held = hidden["held"]
        name_t, phone_t = token_of(held, name), token_of(held, phone)
        secret_t = token_of(held, "Slon42" if lang == "cs" else "BlueFox77")
        card_t, health_t = token_of(held, "4111"), token_of(held, "kyčle" if lang == "cs" else "diabetes")
        summary = f"Zákazník {name_t}, tel. {phone_t}, heslo {secret_t}, karta {card_t}, {health_t}."
        status, body = self.service.restore(lang, held, {"summary": summary, "reply_draft": ""})
        self.assertEqual(status, 200)
        out = body["values"]["summary"]
        self.assertIn(name, out)
        self.assertIn(phone, out)
        for token in (secret_t, card_t, health_t):
            self.assertIn(token, out)
            self.assertNotIn(held[token], out)
        self.assertEqual(body["kept"], ["card", "health", "secret"])
        self.assertEqual(body["leftover"]["summary"], False)  # the kept stand-ins are there on purpose

    def test_policy_cs(self):
        self.check_policy("cs", CS_MESSAGE, "Jana Testová", "777 123 456")

    def test_policy_en(self):
        self.check_policy("en", EN_MESSAGE, "John Example", "020 7946 0000")

    def test_kept_stand_in_written_loosely_or_in_english(self):
        status, hidden = self.service.hide("cs", CS_MESSAGE)
        held = hidden["held"]
        secret_t = token_of(held, "Slon42")
        letters = secret_t[1:-1].rsplit(" ", 1)[1]
        summary = f"Heslo [password {letters}] a [Heslo {letters}]."
        status, body = self.service.restore("cs", held, {"summary": summary})
        self.assertEqual(status, 200)
        self.assertEqual(body["values"]["summary"], f"Heslo {secret_t} a {secret_t}.")
        self.assertEqual((body["kept"], body["leftover"]), (["secret"], {"summary": False}))

    def test_account_card_or_birth_number_under_an_allowlisted_label_stays_hidden(self):
        # The filter files these under address or reference; the label alone would bring them back.
        cases = [
            ("cs", "Dobrý den, pošlete přeplatek na účet 19-2000145399/0800, děkuji.", "address", "2000145399"),
            ("cs", "Moje karta: 5555 5555 5555 4444 03 27, prosím o vrácení peněz.", "reference", "4444"),
            ("cs", "Karta 4111 1111 1111 1111 12 28", "reference", "1111"),
            ("en", "Card 4111 1111 1111 1111 12 28", "reference", "1111"),
            ("en", "Please refund to my account number 12345678.", "reference", "12345678"),
            ("en", "Bank account 31926819", "reference", "31926819"),
            ("cs", "Rodné číslo 8562011234 99.", "reference", "8562011234"),
            # The value alone has lost its cue: a birth or insurance number, an account without its bank code, an NHS
            # number filed as a plain number, and an ID card, a passport or a 9-digit birth number the filter files as a
            # phone and the service relabels by its cue (Filter._cue_kind).
            ("cs", "Moje rodné číslo je 855101 1227.", "reference", "855101"),
            ("cs", "Číslo pojištěnce: 855101 1227.", "reference", "855101"),
            ("en", "My Czech birth number is 855101 1227.", "reference", "855101"),
            ("cs", "Rodné číslo 525101 123.", "birth_number", "525101"),
            ("cs", "Peníze vraťte na můj účet číslo 7654321, banka Fio.", "reference", "7654321"),
            ("cs", "Číslo účtu: 19-1234567.", "reference", "1234567"),
            ("en", "Please refund to account 1234567 at Barclays.", "reference", "1234567"),
            ("en", "My NHS number is 485 777 3456.", "reference", "485 777"),
            ("en", "ID card number 123 456 789.", "id_document", "123 456"),
            ("en", "My passport number is 123 456 789.", "id_document", "123 456"),
        ]
        for lang, text, kind, part in cases:
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual((status, hidden["kinds"]), (200, [kind]))
                token = token_of(hidden["held"], part)
                status, body = self.service.restore(lang, hidden["held"], {"summary": f"Prosí o vrácení: {token}."})
                self.assertEqual(status, 200)
                self.assertEqual(body["values"]["summary"], f"Prosí o vrácení: {token}.")
                self.assertNotIn(part, body["values"]["summary"])
                self.assertEqual((body["kept"], body["leftover"]), ([kind], {"summary": False}))

    def test_order_number_still_comes_back(self):
        for lang, text, number in (("cs", "Objednávka 2026-0412 nedorazila.", "2026-0412"),
                                   ("en", "My order OBJ-2026-04120 has not arrived.", "OBJ-2026-04120")):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual(hidden["kinds"], ["reference"])
                token = token_of(hidden["held"], number)
                status, body = self.service.restore(lang, hidden["held"], {"summary": f"Reklamace {token}."})
                self.assertEqual((body["values"]["summary"], body["kept"]), (f"Reklamace {number}.", []))
        # Phones in a phone's shape come back too, next to an order number.
        status, hidden = self.service.hide("cs", "Objednávka 2026-1188 nedorazila, volejte 602 111 333.")
        held = hidden["held"]
        summary = f"Reklamace {token_of(held, '2026')}, tel. {token_of(held, '602')}."
        status, body = self.service.restore("cs", held, {"summary": summary})
        self.assertEqual((body["values"]["summary"], body["kept"]), ("Reklamace 2026-1188, tel. 602 111 333.", []))

    def test_ids_filed_as_phones_get_their_label(self):
        # The vendored filter files these as phones; the last cue before the number in its sentence decides.
        labels = vendored_labels()
        for lang, text, kinds, number in (
            ("cs", "Číslo mého OP je 223 456 789, jmenuji se Petr Vzorek.", ["id_document", "name"], "223 456 789"),
            ("cs", "Řidičský průkaz č. 523 456 789, prosím o ověření.", ["id_document"], "523 456 789"),
            ("en", "My passport number is 456 789 123 and my phone is 07700 900456.", ["id_document", "phone"], "456 789 123"),
            ("en", "ID card number 234 567 890, please check it.", ["id_document"], "234 567 890"),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual((status, hidden["kinds"]), (200, kinds))
                token = token_of(hidden["held"], number)
                self.assertEqual(S.STAND_IN.fullmatch(token).group(1), labels[lang]["id_document"])
                status, body = self.service.restore(lang, hidden["held"], {"summary": f"OP {token}."})
                self.assertEqual((body["values"]["summary"], body["kept"]), (f"OP {token}.", ["id_document"]))
        # A phone cue after the ID cue, or a phone cue alone, keeps a phone a phone, and it comes back.
        for lang, text, phone in (("cs", "Posílám číslo pasu 345678912 a telefon 602 111 333.", "602 111 333"),
                                  ("cs", "Volejte mi na 602 111 333, pas mám u sebe.", "602 111 333"),
                                  ("cs", "Mám nový pas. Volejte na 602 111 333.", "602 111 333"),
                                  ("en", "Please call me on 07700 900456, I have my passport ready.", "07700 900456")):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                token = token_of(hidden["held"], phone)
                self.assertEqual(S.STAND_IN.fullmatch(token).group(1), labels[lang]["phone"])
                status, body = self.service.restore(lang, hidden["held"], {"summary": f"Tel. {token}."})
                self.assertEqual(body["values"]["summary"], f"Tel. {phone}.")

    def test_czech_name_forms_are_hidden(self):
        for text, forms in (
            ("Zdraví Jana Pokusná. Paní Pokusné prosím zavolejte, zboží je pro Pokusnou.", ("Pokusné", "Pokusnou")),
            ("Jmenuji se Marek Vzorek. Fakturu prosím pošlete Vzorkovi do firmy.", ("Vzorkovi",)),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide("cs", text)
                self.assertEqual((status, hidden["kinds"]), (200, ["name"]))
                for form in forms:
                    self.assertNotIn(form, hidden["text"])
                    token = token_of(hidden["held"], form)
                    status, body = self.service.restore("cs", hidden["held"], {"summary": f"Pro {token}."})
                    self.assertEqual(body["values"]["summary"], f"Pro {form}.")
        # Words that only start like a name stay: another ending, or no name found at all.
        status, hidden = self.service.hide("cs", "Jmenuji se Jana Testová. Testovací objednávka 2026-0412, notebook Lenovo.")
        self.assertIn("Testovací objednávka", hidden["text"])
        self.assertIn("Lenovo", hidden["text"])
        self.assertEqual(S.name_stems("Pokusná"), {"pokusn"})
        self.assertEqual(S.name_stems("Vzorek"), {"vzorek", "vzork"})
        self.assertEqual(S.name_stems("Ota"), set())

    def test_health_phrases_the_filter_misses(self):
        for lang, text, phrase in (
            ("cs", "Zítra jdu do nemocnice na operaci srdce, proto prosím o rychlé vyřízení.", "jdu do nemocnice na operaci srdce"),
            ("cs", "Půjdu na operaci kyčle, takže objednávku převezme soused.", "Půjdu na operaci kyčle"),
            ("cs", "Jsem nemocný, proto prosím o odklad.", "Jsem nemocný"),
            ("cs", "Jsme na neschopence oba.", "na neschopence"),
            ("en", "I am going into hospital for heart surgery next week.", "I am going into hospital for heart surgery"),
            ("en", "I'm having surgery on my knee, so my neighbour will sign.", "I'm having surgery on my knee"),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual((status, hidden["kinds"]), (200, ["health"]))
                self.assertIn(phrase, hidden["held"].values())
        # A hospital as the customer or the place of delivery, and a business operation, stay.
        for text in ("Dodáváme počítače do nemocnice v Brně, potřebujeme 20 kusů.",
                     "Jsme nemocnice v Olomouci a chceme 40 notebooků.",
                     "Čekáme na operaci skladu, pak objednáme."):
            with self.subTest(text=text):
                status, hidden = self.service.hide("cs", text)
                self.assertEqual((hidden["text"], hidden["kinds"]), (text, []))

    def test_address_cut_back_to_its_postcode(self):
        for text, address, after in (
            ("Please send the corrected set to 22 Quillmoor Lane, Testbury TB2 9ZZ before Saturday.",
             "22 Quillmoor Lane, Testbury TB2 9ZZ", " before Saturday."),
            ("Deliver to 14 Quarnby Road, Exampleton EX1 2AB by Friday please.",
             "14 Quarnby Road, Exampleton EX1 2AB", " by Friday please."),
            ("Deliver to 14 Quarnby Road, Exampleton EX1 2AB by 5 May please.",
             "14 Quarnby Road, Exampleton EX1 2AB", " by 5 May please."),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide("en", text)
                token = token_of(hidden["held"], "Quillmoor" if "Quillmoor" in text else "Quarnby")
                self.assertEqual(hidden["held"][token], address)
                self.assertTrue(hidden["text"].endswith(token + after))
        # A name the overrun ate into is not let out: the tail stays in the address.
        status, hidden = self.service.hide("en", "Ship it to 22 Quillmoor Lane, Testbury TB2 9ZZ, John Example will sign.")
        self.assertNotIn("John", hidden["text"])
        self.assertNotIn("xample", hidden["text"])

    def test_rules_after_the_blind_set_hide(self):
        # One case per rule, written for this test, not taken from the blind set. Each part must be gone, held under
        # the kind given; Slovak, German and mixed text go to the Czech filter, as in the workflow.
        for lang, text, parts, kind in (
            ("cs", "Faktura FA20261234 nedorazila, prosím o kopii.", ("FA20261234",), "reference"),
            ("cs", "Navazujeme na smlouvu KS-12/2025 z loňska.", ("KS-12/2025",), "reference"),
            ("cs", "Guten Tag, die Rechnung 8812-AT ist leider falsch.", ("8812-AT",), "reference"),
            ("cs", "Kolik stojí karafa s rytím? Díky, pepa", ("pepa",), "name"),
            ("en", "Could you quote two vases? Thanks again, maria lopez", ("maria", "lopez"), "name"),
            ("cs", "Cenu prosím pošlete e-mailem. Radek", ("Radek",), "name"),
            ("cs", "Napište mi na petr.k zavináč example tečka cz, díky.", ("petr.k", "example tečka cz"), "email"),
            ("en", "Please mail me at anna.b (at) example (dot) org about the order.", ("anna.b", "(dot) org"), "email"),
            ("cs", "Bitte Lieferung an Lindenweg 4, 10115 Berlin.", ("Lindenweg", "10115", "Berlin"), "address"),
            ("cs", "Für den Rabatt: geboren am 12. März 1979.", ("März 1979",), "birth_date"),
            ("cs", "Manžel jezdí na vozíku, potřebujeme bezbariérový vstup.", ("vozíku",), "health"),
            ("cs", "Mám průkaz ZTP, mám nárok na slevu?", ("ZTP",), "health"),
            ("cs", "Dcera je v pátém měsíci těhotenství, chce vázu.", ("pátém měsíci", "těhotenství"), "health"),
            ("en", "My wife is in a wheelchair, so please bring it to the door.", ("wheelchair",), "health"),
            ("en", "I'm six months pregnant and need it before the birth.", ("pregnant",), "health"),
            ("cs", "Léčím se s cukrovkou, takže pozor na sladké dárky.", ("cukrovkou",), "health"),
            ("cs", "Ich bin schwanger und brauche die Lieferung bald.", ("schwanger",), "health"),
            ("cs", "Byl jsem ve vězení, teď začínám znovu a chci dárek.", ("vězení",), "personal"),
            ("en", "I have a criminal record from years ago, is that a problem for credit?", ("criminal record",), "personal"),
            ("cs", "Vydělávám 32 000 Kč čistého, šlo by to na splátky?", ("32 000",), "income"),
            ("en", "I earn £1,800 a month, could I pay in parts?", ("1,800",), "income"),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual(status, 200)
                for part in parts:
                    self.assertNotIn(part, hidden["text"])
                self.assertIn(kind, hidden["kinds"])
        # A password with many digits stays a password: the reference rule never takes over a kept kind.
        status, hidden = self.service.hide("cs", "Přihlašovací heslo Abc123456 nefunguje.")
        self.assertEqual(hidden["kinds"], ["secret"])

    def test_rules_after_the_blind_set_leave_business_text(self):
        for lang, text in (
            ("en", "We'd like to order 300 glasses for the event."),
            ("cs", "Objednávka 12000 ks sklenic, dodání v lednu."),
            ("cs", "Rozměr 900x1950mm, kalené sklo dle EN12150."),
            ("cs", "Děkuji za odpověď."),
            ("cs", "Kolik to bude stát? Spěchá"),
            ("cs", "Mám zájem o katalog. Hezký den"),
            ("en", "We will be at home. We can sign for it."),
            ("cs", "Zboží převezeme na vozíku do skladu."),
            ("cs", "Rozpočet je 18 000 Kč, stačí to?"),
            ("en", "Do you have wheelchair access at the shop?"),
            ("cs", "Guten Tag, bitte liefern Sie 20 Gläser bis Freitag."),
            ("en", "Thank you very much for your help."),
            ("en", "Model GX2000 or GX3000, which is lighter?"),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual((hidden["text"], hidden["kinds"]), (text, []))

    def test_phone_held_as_a_card_gets_the_phone_label(self):
        # A number with + or 00 in front is never a payment card, so Claude reads a phone. The restore reads the value
        # again, the filter still calls it a card, and it keeps its stand-in in the summary (the owner's call to change).
        labels = vendored_labels()
        for text, phone in (("Volejte na 00420777888999 kdykoli.", "00420777888999"),
                            ("Rückruf bitte unter 0049 151 23456789.", "0049 151 23456789")):
            with self.subTest(text=text):
                status, hidden = self.service.hide("cs", text)
                self.assertEqual(hidden["kinds"], ["phone"])
                token = token_of(hidden["held"], phone)
                self.assertEqual(S.STAND_IN.fullmatch(token).group(1), labels["cs"]["phone"])
                status, body = self.service.restore("cs", hidden["held"], {"summary": f"Tel. {token}."})
                self.assertEqual(body["values"]["summary"], f"Tel. {token}.")
        # A real test card stays a card.
        status, hidden = self.service.hide("cs", "Platil jsem kartou 4111 1111 1111 1111.")
        self.assertEqual(hidden["kinds"], ["card"])

    def test_blind_set_rule_helpers(self):
        for value, want in (("FV20260311", True), ("JD014600003GB", True), ("A1234", False), ("900x1950mm", False),
                            ("EN12150", False), ("Winter2026", False), ("12345678", False)):
            with self.subTest(value=value):
                self.assertEqual(S.letter_code(value), want)
        for value, want in (("sml-77/2026", True), ("4471-de", True), ("12345", True), ("300", False), ("2026", False)):
            with self.subTest(value=value):
                self.assertEqual(S.code_after_cue(value), want)
        for value, want in (("honza", True), ("Ing. Jana Vzorová", True), ("moc", False), ("Spěchá", False),
                            ("Hezký den", False), ("Ing.", False)):
            with self.subTest(value=value):
                self.assertEqual(S.signature_name(value), want)

    def test_rules_after_the_second_blind_set_hide(self):
        # One case per rule, written for this test, not taken from the blind sets. Each part must be gone, held under
        # the kind given; German text goes to the Czech filter, as in the workflow.
        for lang, text, parts, kind in (
            ("cs", "PIN: 4821, karta nefunguje.", ("4821",), "secret"),
            ("cs", "Der Bestätigungscode lautet 99231.", ("99231",), "secret"),
            ("en", "Contact: Ellie Novak, +44 20 7946 0123", ("Ellie", "Novak"), "name"),
            ("en", "Ship to:\nAnna Smith-Jones\n12 Oak Lane\nTestbury TB2 9ZZ", ("Smith-Jones",), "name"),
            ("cs", "Posílám údaje: Jan Testovský, datum narození 1. 2. 1980.", ("Testovský",), "name"),
            ("en", "The name on the parcel is Kowal-Brown. Thanks.", ("Kowal-Brown",), "name"),
            ("cs", "Děkuji.\nPavel Zkušební\nZa Humny 233/7, Kroměříž\n604 512 778", ("Zkušební",), "name"),
            ("cs", "Mit freundlichen Grüßen\nS. Probe\nGeschäftsführerin", ("Probe",), "name"),
            ("en", "Best,\nRory Testman\nSenior SEO Strategist", ("Testman",), "name"),
            ("en", "Thank you! Noor Al-Testi", ("Al-Testi",), "name"),
            ("cs", "Doručte na Za Humny 233/7, Kroměříž prosím.", ("Humny", "Kroměříž"), "address"),
            ("cs", "Adresa:\nNad Lomem 1189\n252 41 Dolní Břežany", ("Lomem", "1189"), "address"),
            ("cs", "Bitte abholen bei:\nGerda Probe-Muster\nAm Testbrunnen 7a\n91054 Erlangen", ("Testbrunnen", "Erlangen"),
             "address"),
            ("en", "Ship to 418 Oak Hollow Rd, Asheville, NC 28806 please.", ("Asheville", "28806"), "address"),
            ("cs", "Pošlete to na P.O. Box 48213, Dubai, UAE.", ("48213", "Dubai"), "address"),
            ("cs", "Erreichbar unter Tel. 09131 / 88 42 07 ab 9 Uhr.", ("09131", "88 42 07"), "phone"),
            ("cs", "Vyzvedne to brat autom KE 552GR v sobotu.", ("552GR",), "plate"),
            ("en", "I'm hard of hearing, so e-mail please.", ("hearing",), "health"),
            ("en", "My son is allergic to nickel, is the glass safe?", ("nickel",), "health"),
            ("cs", "Manžel je po mrtvici na vozíku.", ("mrtvici", "vozíku"), "health"),
            ("cs", "Ich gehe nach einer Hüft-OP noch an Krücken.", ("Hüft-OP", "Krücken"), "health"),
            ("cs", "Mám cukrovku, tak nemůžu dlouho stát.", ("cukrovku",), "health"),
            ("en", "I live on a 780 EUR monthly scholarship.", ("780", "scholarship"), "income"),
            ("cs", "Dostávám 9 800 Kč důchodu, šlo by to na splátky?", ("9 800",), "income"),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual(status, 200)
                for part in parts:
                    self.assertNotIn(part, hidden["text"])
                self.assertIn(kind, hidden["kinds"])
        # A job title under a name stays, and a street takes no word of the sentence before it.
        status, hidden = self.service.hide("cs", "Mit freundlichen Grüßen\nS. Probe\nGeschäftsführerin")
        self.assertTrue(hidden["text"].endswith("\nGeschäftsführerin"))
        status, hidden = self.service.hide("cs", "Doručte na Vzorová 8, 602 00 Brno do čtvrtka.")
        self.assertTrue(hidden["text"].startswith("Doručte na ["))

    def test_rules_after_the_second_blind_set_leave_business_text(self):
        for lang, text in (
            ("cs", "Chceme Vázy 3, Sklenice 12 a Karafy 2, dodání do Brna."),
            ("cs", "Lieferung 2\n10000 Stück bis Freitag."),
            ("en", "We sell a tan leather case and a PIN badge set."),
            ("en", "Your PIN badge is nice."),
            ("en", "I get 20 % off with the code, right?"),
            ("en", "The 2026 model Glass 300 costs 120 EUR."),
            ("en", "Contact: sales team, please."),
            ("en", "Please call our office on weekdays."),
            ("cs", "Rozměr 60/40, Kroměříž chce dvě."),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual((hidden["text"], hidden["kinds"]), (text, []))

    def test_one_time_code_gets_the_password_label(self):
        # The filter holds a one-time code as a number, which comes back in the summary; after its cue it is a
        # password, which never does.
        labels = vendored_labels()
        for lang, text, code in (("cs", "Nejde mi přihlásit, přišel kód 583920 ale nefunguje.", "583920"),
                                 ("en", "Please enter the one-time code 771204 we sent you.", "771204")):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual(hidden["kinds"], ["secret"])
                token = token_of(hidden["held"], code)
                self.assertEqual(S.STAND_IN.fullmatch(token).group(1), labels[lang]["secret"])
                status, body = self.service.restore(lang, hidden["held"], {"summary": f"Kód {token}."})
                self.assertEqual(body["values"]["summary"], f"Kód {token}.")
        # An order number after its own cue stays a number and comes back.
        status, hidden = self.service.hide("cs", "Kód objednávky 583920 nesedí.")
        self.assertNotIn("secret", hidden["kinds"])

    def test_second_blind_set_rule_helpers(self):
        for value, want in (("4821", True), ("ab3c", False), ("12a4", True), ("nice", False)):
            with self.subTest(value=value):
                self.assertEqual(S.otp_code(value), want)
        for line, want in (("Geschäftsführerin", True), ("asistentka ředitele", True), ("Senior SEO Strategist", True),
                           ("Pavla Dudková", False), ("Leadbetter", False)):
            with self.subTest(line=line):
                self.assertEqual(S.job_title(line), want)
        for value, last, want in (("je Jana Malá", True, "Jana Malá"), ("Ellie Novak and", False, "Ellie Novak"),
                                  ("sales team", False, "")):
            with self.subTest(value=value):
                self.assertEqual(S.capitalised_run(value, last), want)
        for value, want in (("09131 / 88 42 07", True), ("12.03.1985", False), ("123", False)):
            with self.subTest(value=value):
                self.assertEqual(S.phone_digits(value), want)
        self.assertFalse(S.signature_name("Weinstube Muster GmbH"))

    def test_rules_after_the_third_blind_set_hide(self):
        # One case per rule, written for this test, not taken from the blind sets.
        for lang, text, parts, kind in (
            ("en", "The reset code you sent was 448812 but it expired.", ("448812",), "secret"),
            ("cs", "Kód, který mi přišel, je 7720, ale nejde to.", ("7720",), "secret"),
            ("cs", "Poslední objednávka byla ta č. 5512, prosím o stejné.", ("5512",), "reference"),
            ("cs", "Číslo objednávky z loňského roku je 2024/377.", ("2024/377",), "reference"),
            ("cs", "K věci č. QX-4410 volejte jednateli.", ("QX-4410",), "reference"),
            ("en", "Our account ref is KLM-5521, please invoice us.", ("KLM-5521",), "reference"),
            ("en", "Ship to: Aoife O'Testa, 4 Elm Row, Dublin D08 W2K4.", ("O'Testa",), "name"),
            ("en", "Ship to: Aoife O'Testa, 4 Elm Row, Dublin D08 W2K4.", ("D08", "W2K4"), "address"),
            ("cs", "Seit meiner Knieoperation kann ich nicht fahren.", ("Knieoperation",), "health"),
            ("en", "My father is HIV positive, please be discreet.", ("HIV", "positive"), "health"),
            ("en", "The landlord is evicting us next month.", ("evicting",), "personal"),
            ("cs", "Mám dluhy a nesplácím půjčku, šlo by to na splátky?", ("dluhy", "nesplácím"), "personal"),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual(status, 200)
                for part in parts:
                    self.assertNotIn(part, hidden["text"])
                self.assertIn(kind, hidden["kinds"])
        # A word that leads into a detail stays outside its stand-in.
        status, hidden = self.service.hide("cs", "Som Peter Testovič, narodený 1.2.1980, bývam v Nitre.")
        self.assertTrue(hidden["text"].startswith("Som ["))
        status, hidden = self.service.hide("cs", "Adresa Za Humny 9, 530 02 Pardubice, děkuji.")
        self.assertTrue(hidden["text"].startswith("Adresa ["))

    def test_rules_after_the_third_blind_set_leave_business_text(self):
        for lang, text in (
            ("cs", "Model GX-3000 je skladem?"),
            ("cs", "Faktura za leden je 12 000 Kč, děkuji."),
            ("en", "We need 4 pcs, order of 2026 is fine."),
            ("cs", "Byt č. 5, zvonek vlevo."),
            ("en", "The cooperation with your team was great."),
        ):
            with self.subTest(text=text):
                status, hidden = self.service.hide(lang, text)
                self.assertEqual((hidden["text"], hidden["kinds"]), (text, []))
        self.assertEqual(S.name_part("Som Martin Hronec"), "Martin Hronec")
        self.assertEqual(S.name_part("Adresa"), "")

    def test_private_number_shapes(self):
        for value in ("12345678", "8562011234 99", "850101/1234", "850101 / 1234", "4111 1111 1111 1111",
                      "5555-5555-5555-4444", "4111 1111 1111 1111 12", "1234.5678.9012.3", "na účet 123456/0100",
                      "855101 1227", "855101-1227", "525101 123"):
            with self.subTest(value=value):
                self.assertTrue(S.private_number(value))
        for value in ("2026-0412", "OBJ-2026-04120", "777 123 456", "Jana Testová", "1234 5678 9012", "110 00 Praha 1",
                      "1234567", "12. 3. 2026"):
            with self.subTest(value=value):
                self.assertFalse(S.private_number(value))

    def test_phone_and_order_number_shapes(self):
        for value in ("602 111 333", "602111333", "+420 601 234 567", "+420601234567", "020 7946 0000", "07700 900123",
                      "00420 602 111 333", "tel. 777 123 456"):
            with self.subTest(phone=value):
                self.assertTrue(S.phone_shape(value))
        for value in ("123 456 789", "525101 123", "855101 1227", "855101/1227", "8551011227", "12345", "+42", "tel."):
            with self.subTest(phone=value):
                self.assertFalse(S.phone_shape(value))
        for value in ("2026-0412", "2026/04120", "OBJ-2026-04120", "INV2026", "123456", "12345"):
            with self.subTest(reference=value):
                self.assertTrue(S.order_shape(value))
        for value in ("1234567", "7654321", "19-1234567", "855101 1227", "485 777 3456", "1234-5678"):
            with self.subTest(reference=value):
                self.assertFalse(S.order_shape(value))

    def test_invented_stand_in_in_summary_is_leftover(self):
        status, hidden = self.service.hide("cs", "Jmenuji se Jana Testová.")
        status, body = self.service.restore("cs", hidden["held"], {"summary": "Píše [jméno A], kolega [jméno Z]."})
        self.assertEqual(body["values"]["summary"], "Píše Jana Testová, kolega [jméno Z].")
        self.assertEqual(body["leftover"]["summary"], True)

    # --- both languages (review point 8) ----------------------------------------------------------------------------

    def test_czech_label_back_for_an_english_hide(self):
        status, hidden = self.service.hide("en", "Hello, my name is John Example.")
        self.assertEqual(hidden["held"], {"[name A]": "John Example"})
        status, body = self.service.restore("en", hidden["held"], {"summary": "Zavolat [jméno A]."})
        self.assertEqual(body["values"]["summary"], "Zavolat John Example.")
        self.assertEqual(body["leftover"]["summary"], False)

    def test_english_label_back_for_a_czech_hide(self):
        status, hidden = self.service.hide("cs", "Dobrý den, jmenuji se Jana Testová.")
        self.assertEqual(hidden["held"], {"[jméno A]": "Jana Testová"})
        status, body = self.service.restore("cs", hidden["held"], {"summary": "Call [name A] back."})
        self.assertEqual(body["values"]["summary"], "Call Jana Testová back.")
        self.assertEqual(body["leftover"]["summary"], False)

    def test_other_language_invented_stand_in_is_leftover(self):
        status, body = self.service.restore("cs", {}, {"summary": "Klient [phone Q] volal."})
        self.assertEqual(body["leftover"]["summary"], True)

    # --- the reply draft: never restored (review point 7) -----------------------------------------------------------

    def test_draft_markers_cs(self):
        status, hidden = self.service.hide("cs", "Jmenuji se Jana Testová, telefon 777 123 456.")
        held = hidden["held"]
        name_t, phone_t = token_of(held, "Testová"), token_of(held, "777")
        phone_letter = phone_t[1:-1].rsplit(" ", 1)[1]
        draft = (f"Dobrý den {name_t}, zavoláme na telefon {phone_letter}, [Telefon {phone_letter}], "
                 f"[phone {phone_letter}] i [jméno Z] a [e-mail Q].")
        status, body = self.service.restore("cs", held, {"reply_draft": draft})
        self.assertEqual(status, 200)
        out = body["values"]["reply_draft"]
        self.assertEqual(out, "Dobrý den (vynecháno), zavoláme na (vynecháno), (vynecháno), (vynecháno) i (vynecháno) a (vynecháno).")
        self.assertEqual((body["draft_removed"], body["leftover"]), (6, {"reply_draft": False}))
        for value in held.values():
            self.assertNotIn(value, out)

    def test_draft_markers_en(self):
        status, hidden = self.service.hide("en", "Hello, my name is John Example, phone 020 7946 0000.")
        held = hidden["held"]
        draft = f"Dear {token_of(held, 'John')}, we will call [jméno B] and [name Z]."
        status, body = self.service.restore("en", held, {"reply_draft": draft, "summary": ""})
        self.assertEqual(body["values"]["reply_draft"], "Dear (left out), we will call (left out) and (left out).")
        self.assertEqual(body["draft_removed"], 3)

    def test_empty_held_still_checks(self):
        # Nothing held: the leftover checks and the draft markers run all the same (review point 13).
        status, body = self.service.restore("cs", {}, {"summary": "Píše [jméno A].", "reply_draft": "Dobrý den [jméno A], děkujeme."})
        self.assertEqual(status, 200)
        self.assertEqual(body["values"], {"summary": "Píše [jméno A].", "reply_draft": "Dobrý den (vynecháno), děkujeme."})
        self.assertEqual(body["leftover"], {"summary": True, "reply_draft": False})
        self.assertEqual(body["draft_removed"], 1)

    def test_draft_stand_ins_without_brackets(self):
        # Decision 6: a stand-in in the draft becomes the marker with or without brackets, where leftover() can tell.
        cases = [
            ("cs", "Dobrý den, jméno Z a heslo Q.", "Dobrý den, (vynecháno) a (vynecháno).", 2),
            ("cs", "Zavoláme na telefon C, data narození D a e-mail - Q.", "Zavoláme na (vynecháno), (vynecháno) a (vynecháno).", 3),
            ("cs", "Dobrý den,\njméno Z\nDěkujeme.", "Dobrý den,\n(vynecháno)\nDěkujeme.", 1),
            ("en", "Dear name Z, we will call phone Q about date of birth C.", "Dear (left out), we will call (left out) about (left out).", 3),
            ("cs", "Klient phone Z volal.", "Klient (vynecháno) volal.", 1),
        ]
        for lang, draft, want, count in cases:
            with self.subTest(draft=draft):
                status, body = self.service.restore(lang, {}, {"reply_draft": draft})
                self.assertEqual(status, 200)
                self.assertEqual(body["values"]["reply_draft"], want)
                self.assertEqual((body["draft_removed"], body["leftover"]), (count, {"reply_draft": False}))
        # Ordinary words before a capital stay, and so does a stand-in the sender typed (round brackets).
        for lang, draft in (("cs", "Stiskněte tlačítko A, položku B a variantu C. Tarif se jmenuje A."),
                            ("cs", "Napsal (jméno A) do formuláře."), ("en", "Option A or plan B, see A&E.")):
            with self.subTest(draft=draft):
                status, body = self.service.restore(lang, {}, {"reply_draft": draft})
                self.assertEqual((body["values"]["reply_draft"], body["draft_removed"]), (draft, 0))

    def test_ordinary_brackets_stay_in_the_draft(self):
        draft = "Cena [orientační] platí do pátku, the number I gave is fine."
        status, body = self.service.restore("cs", {}, {"reply_draft": draft})
        self.assertEqual((body["values"]["reply_draft"], body["draft_removed"]), (draft, 0))

    # --- limits and fixed error codes -------------------------------------------------------------------------------

    def assert_error(self, result, status: int, code: str):
        got_status, data, response = result
        self.assertEqual(got_status, status, data)
        self.assertEqual(json.loads(data), {"v": 1, "error": code})
        self.assertEqual(response.getheader("Content-Type"), "application/json; charset=utf-8")

    def raw_post(self, path: str, body: bytes, content_type: str = "application/json"):
        return self.service.call("POST", path, body, {"Content-Type": content_type, "Content-Length": str(len(body))})

    def test_bad_json(self):
        for body in (b"not json", b"", b'{"v":1,"v":1,"lang":"cs","text":"x"}', b'{"v":NaN,"lang":"cs","text":"x"}',
                     b"\xff\xfe", b"[" * 50_000, '{"v":1,"lang":"cs","text":"Ján"}'.encode("cp1250")):
            with self.subTest(body=body[:20]):
                self.assert_error(self.raw_post("/v1/hide", body), 400, "bad_json")

    def test_bad_field(self):
        hides = [
            {"v": 1, "lang": "cs"}, {"v": 1, "lang": "cs", "text": "x", "more": 1}, {"v": 2, "lang": "cs", "text": "x"},
            {"v": True, "lang": "cs", "text": "x"}, {"v": 1.0, "lang": "cs", "text": "x"}, {"v": 1, "lang": "de", "text": "x"},
            {"v": 1, "lang": ["cs"], "text": "x"}, {"v": 1, "lang": "cs", "text": 5}, [], "text",
        ]
        for payload in hides:
            with self.subTest(payload=payload):
                self.assert_error(self.raw_post("/v1/hide", json.dumps(payload).encode()), 400, "bad_field")
        good = {"v": 1, "lang": "cs", "held": {"[jméno A]": "Jana Testová"}, "values": {"summary": "x"}}
        restores = [
            {**good, "held": {"[jméno a]": "x"}}, {**good, "held": {"jméno A": "x"}}, {**good, "held": {"[jméno AB]": "x"}},
            {**good, "held": {"[jméno AAAA]": "x"}}, {**good, "held": {f"[{'x' * 41} A]": "x"}}, {**good, "held": {"[ jméno A]": "x"}},
            {**good, "held": {"[jméno A]": 1}}, {**good, "held": []}, {**good, "values": {"other": "x"}},
            {**good, "values": {"summary": 1}}, {**good, "values": "x"}, {k: v for k, v in good.items() if k != "values"},
            {**good, "held": {"[name A]": "x"}},  # an English label in a Czech restore
        ]
        for payload in restores:
            with self.subTest(payload=payload):
                self.assert_error(self.raw_post("/v1/restore", json.dumps(payload).encode()), 400, "bad_field")

    def test_lone_surrogate(self):
        escaped = b'{"v":1,"lang":"cs","text":"Jana \\ud800 Testov\xc3\xa1"}'
        self.assert_error(self.raw_post("/v1/hide", escaped), 400, "bad_text")
        encoded = b'{"v":1,"lang":"cs","text":"Jana \xed\xa0\x80"}'  # the surrogate itself encoded in the bytes
        self.assert_error(self.raw_post("/v1/hide", encoded), 400, "bad_text")
        in_key = b'{"v":1,"lang":"cs","held":{"[jm\\udc00no A]":"x"},"values":{"summary":"x"}}'
        self.assert_error(self.raw_post("/v1/restore", in_key), 400, "bad_text")
        pair = '{"v":1,"lang":"cs","text":"\\ud83d\\ude00 ok"}'.encode()  # a real pair is one sign
        self.assertEqual(self.raw_post("/v1/hide", pair)[0], 200)

    def test_not_found_and_method(self):
        for path in ("/", "/v1/hide/", "/v1/health?x=1", "/v2/hide", "/leak-marker-path"):
            with self.subTest(path=path):
                self.assert_error(self.service.call("GET", path), 404, "not_found")
        self.assert_error(self.service.call("FOO", "/nope"), 404, "not_found")
        for method, path in (("GET", "/v1/hide"), ("POST", "/v1/health"), ("PUT", "/v1/restore"), ("DELETE", "/v1/hide"),
                             ("FOO", "/v1/hide")):
            with self.subTest(method=method, path=path):
                result = self.service.call(method, path, b"{}", {"Content-Length": "2", "Content-Type": "application/json"})
                self.assert_error(result, 405, "method")
                self.assertEqual(result[2].getheader("Allow"), S.ROUTES[path])
        status, data, _ = self.service.call("HEAD", "/v1/hide")
        self.assertEqual((status, data), (405, b""))

    def test_length_required(self):
        self.assert_error(self.service.call("POST", "/v1/hide", None, {"Content-Type": "application/json"}), 411, "length_required")
        chunked = {"Content-Type": "application/json", "Transfer-Encoding": "chunked"}
        self.assert_error(self.service.call("POST", "/v1/hide", b"0\r\n\r\n", chunked), 411, "length_required")
        self.assert_error(self.service.call("POST", "/v1/hide", None, {"Content-Type": "application/json", "Content-Length": "x"}),
                          411, "length_required")

    def test_too_large(self):
        self.assert_error(self.service.call("POST", "/v1/hide", None, {"Content-Type": "application/json", "Content-Length": "65537"}),
                          413, "too_large")
        self.assert_error(self.raw_post("/v1/hide", json.dumps({"v": 1, "lang": "cs", "text": "a" * 20_001}).encode()), 413, "too_large")
        self.assertEqual(self.raw_post("/v1/hide", json.dumps({"v": 1, "lang": "cs", "text": "a" * 20_000}).encode())[0], 200)
        many = {f"[jméno {chr(65 + i % 26) * (i // 26 + 1)}]": "x" for i in range(78)}
        many.update({f"[telefon {chr(65 + i % 26) * (i // 26 + 1)}]": "x" for i in range(78)})
        many.update({f"[číslo {chr(65 + i % 26) * (i // 26 + 1)}]": "x" for i in range(45)})
        self.assertEqual(len(many), 201)
        for held, values in ((many, {"summary": "x"}), ({"[jméno A]": "x" * 2001}, {"summary": "x"}),
                             ({"[jméno A]": "x"}, {"summary": "x" * 20_001})):
            body = json.dumps({"v": 1, "lang": "cs", "held": held, "values": values}).encode()
            self.assert_error(self.raw_post("/v1/restore", body), 413, "too_large")

    def test_hide_holds_nothing_its_restore_refuses(self):
        # A held value over 2000 characters would pass the hide and fail every restore: the hide refuses it (413),
        # so the lead fails closed before Claude. At 2000 the hide's answer restores.
        password = ("Ab1" * 700)[:2001]
        self.assert_error(self.raw_post("/v1/hide", json.dumps({"v": 1, "lang": "cs", "text": f"Dobrý den, moje heslo je {password} a potřebuji pomoc."}).encode()),
                          413, "too_large")
        status, hidden = self.service.hide("cs", f"Dobrý den, moje heslo je {password[:2000]} a potřebuji pomoc.")
        self.assertEqual(status, 200)
        self.assertEqual([len(value) for value in hidden["held"].values()], [2000])
        status, body = self.service.restore("cs", hidden["held"], {"summary": hidden["text"], "reply_draft": hidden["text"]})
        self.assertEqual((status, body["kept"]), (200, ["secret"]))

    def test_answers_are_plain_ascii(self):
        # n8n's HTTP Request node guesses the charset of an answer with three signs from U+0080 to U+00FF in a row,
        # whatever the header says, and can read UTF-8 as GB18030; every answer is ASCII with \u escapes instead.
        text = "Dobrý den, rozměr 120 × 80 cm, ááá, Größé, jmenuji se Jana Testová, telefon 777 123 456."
        body = json.dumps({"v": 1, "lang": "cs", "text": text}, ensure_ascii=False).encode("utf-8")
        status, data, _ = self.raw_post("/v1/hide", body)
        self.assertEqual(status, 200)
        self.assertTrue(data.isascii(), data[:80])
        hidden = json.loads(data)
        self.assertIn("120 × 80 cm, ááá, Größé", hidden["text"])
        self.assertEqual(sorted(hidden["held"].values()), ["777 123 456", "Jana Testová"])
        restore = json.dumps({"v": 1, "lang": "cs", "held": hidden["held"], "values": {"summary": hidden["text"], "reply_draft": "Dobrý den, ááá."}},
                             ensure_ascii=False).encode("utf-8")
        status, data, _ = self.raw_post("/v1/restore", restore)
        self.assertEqual(status, 200)
        self.assertTrue(data.isascii(), data[:80])
        self.assertEqual(json.loads(data)["values"], {"summary": text, "reply_draft": "Dobrý den, ááá."})
        for method, path in (("GET", "/v1/health"), ("GET", "/nope")):
            self.assertTrue(self.service.call(method, path)[1].isascii(), path)

    def test_json_only(self):
        body = json.dumps({"v": 1, "lang": "cs", "text": "x"}).encode()
        self.assert_error(self.raw_post("/v1/hide", body, "text/plain"), 415, "json_only")
        self.assert_error(self.service.call("POST", "/v1/hide", body, {"Content-Length": str(len(body))}), 415, "json_only")
        self.assertEqual(self.raw_post("/v1/hide", body, "application/json; charset=utf-8")[0], 200)

    def test_too_many_details(self):
        mails = [f"kontakt{i:02d}@example.com" for i in range(79)]
        status, body = self.service.hide("cs", "Pište na " + ", ".join(mails[:78]) + ".")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["held"]), 78)
        self.assertIn("[e-mail ZZZ]", body["held"])
        status, body = self.service.hide("cs", "Pište na " + ", ".join(mails) + ".")
        self.assertEqual((status, body), (422, {"v": 1, "error": "too_many_details"}))

    def test_adversarial_inputs_are_fast(self):
        runs = {
            "spaces": " ", "digits": "1", "letters": "a", "capitals": "A", "pairs": "[]", "at signs": "@", "slashes": "/",
            "digit groups": "1 ", "dotted digits": "1.", "hyphened digits": "1-", "slashed digits": "1/", "mail parts": "a@b/",
            "names": "Jana ", "stand-in starts": "[jméno A ", "plus": "+1 ", "spaced brackets": "[ ", "mixed": "Aa1 [@/.",
        }
        inputs = {name: (run * (5000 // len(run) + 1))[:5000] for name, run in runs.items()}
        inputs["brackets"] = "[" * 2500 + "]" * 2500
        _, normal = self.service.hide("cs", "Jmenuji se Jana Testová, telefon 777 123 456.")
        for name, text in inputs.items():
            self.assertEqual(len(text), 5000, name)
            for lang in ("cs", "en"):
                with self.subTest(input=name, lang=lang):
                    start = time.perf_counter()
                    status, body = self.service.hide(lang, text)
                    hide_time = time.perf_counter() - start
                    start = time.perf_counter()
                    status_r, _ = self.service.restore(lang, normal["held"] if lang == "cs" else {}, {"summary": text, "reply_draft": text})
                    restore_time = time.perf_counter() - start
                    # A run the filter holds as one detail over 2000 characters (a run of digits, of "Jana ") is
                    # refused like any value the restore could not take back.
                    if status == 413:
                        self.assertEqual(body, {"v": 1, "error": "too_large"})
                        self.assertIn(name, ("digits", "digit groups", "dotted digits", "names"))
                    else:
                        self.assertEqual(status, 200)
                    self.assertEqual(status_r, 200)
                    self.assertLess(hide_time, 0.5)
                    self.assertLess(restore_time, 0.5)

    def test_slow_text_is_plain_text_without_the_switch(self):
        # The test-only triggers are a command-line switch; through HTTP they are ordinary text.
        start = time.perf_counter()
        status, body = self.service.hide("cs", S.TEST_SLOW_TEXT)
        self.assertEqual((status, body["text"]), (200, S.TEST_SLOW_TEXT))
        self.assertLess(time.perf_counter() - start, 0.5)
        self.assertEqual(self.service.hide("cs", S.TEST_EXIT_TEXT)[0], 200)


class LogTest(unittest.TestCase):
    def test_no_input_in_the_log(self):
        service = Service()
        secret = ["Zdeňka Pokusná", "608 111 222", "zdenka.pokusna@example.com", "leak-marker"]
        try:
            text = f"Jmenuji se {secret[0]}, telefon {secret[1]}, e-mail {secret[2]} ({secret[3]})."
            self.assertEqual(service.hide("cs", text)[0], 200)
            service.post("/v1/hide", None, raw=text.encode("utf-8"))  # bad_json
            service.post("/v1/hide", None, raw=json.dumps({"v": 1, "lang": "de", "text": text}).encode())  # bad_field
            service.post("/v1/hide", None, raw=('{"v":1,"lang":"cs","text":"\\ud800' + text + '"}').encode())  # bad_text
            service.post("/v1/hide", {"v": 1, "lang": "cs", "text": text}, content_type="text/" + secret[3])  # json_only
            service.call("GET", f"/{secret[3]}?q={secret[1].replace(' ', '')}")  # not_found
            service.call("PUT", f"/v1/hide?{secret[3]}")
            service.restore("cs", {"[jméno A]": secret[0]}, {"summary": text, "reply_draft": text})
            service.restore("cs", {f"[{secret[3]} A]": secret[0]}, {"summary": text})  # bad_field from the worker
        finally:
            log = service.stop()
        for part in secret + [secret[1].replace(" ", ""), "Pokusn", "608"]:
            self.assertNotIn(part, log)
        for line in log.splitlines():
            self.assertRegex(line, r"^shield: (listening on http://127\.0\.0\.1:\d+, filter [0-9a-f]{64}|stopped|"
                                   r"\d{3} [a-z_]+( on /v1/(hide|restore|health))?(: [A-Za-z0-9 ,;.()_-]+)?|"
                                   r"a connection failed or timed out|a client went away before the answer)$")
        self.assertIn("shield: 404 not_found", log)
        self.assertIn("shield: 400 bad_json on /v1/hide", log)


class WorkerTest(unittest.TestCase):
    def test_worker_command_uses_the_production_flags(self):
        self.assertEqual(S.Worker(FILTER).command(), [*PRODUCTION, str(SERVER), "--worker", "--filter", FILTER])
        self.assertEqual(S.Worker(FILTER, test_slow=True).command()[-1], "--test-slow")
        self.assertEqual(S.WORKER_TIMEOUT, 2.0)

    @unittest.skipUnless(os.name == "nt", "Windows job objects; in a container on Linux the service is PID 1")
    def test_busy_worker_ends_with_a_killed_service(self):
        # A kill (TerminateProcess, what Node's child.kill() does in npm start) runs no handler in the service, and a
        # worker stuck in a runaway pattern never reads the end of its input: the job object must end it.
        service = Service("--test-slow-worker")
        handles = []
        try:
            workers = windows_children(service.proc.pid)
            self.assertEqual(len(workers), 1, workers)
            handles = [windows_open(pid) for pid in workers]
            slow = threading.Thread(target=lambda: _quietly(service.hide, "cs", S.TEST_SLOW_TEXT), daemon=True)
            slow.start()
            time.sleep(0.6)  # the worker is inside the slow pattern now
            service.proc.kill()
            for handle in handles:
                self.assertTrue(windows_ended(handle, 5.0), "the busy worker outlived the killed service")
        finally:
            for handle in handles:
                windows_close(handle)
            service.stop()

    def test_slow_worker_is_killed_after_2_s_and_the_next_request_works(self):
        service = Service("--test-slow-worker")
        try:
            start = time.perf_counter()
            status, body = service.hide("cs", S.TEST_SLOW_TEXT)
            took = time.perf_counter() - start
            self.assertEqual((status, body), (503, {"v": 1, "error": "timeout"}))
            self.assertGreaterEqual(took, 1.9)
            self.assertLess(took, 4.0)
            status, body = service.hide("cs", "Volejte 777 123 456.")
            self.assertEqual((status, body["text"]), (200, "Volejte [telefon A]."))
            status, body = service.hide("cs", S.TEST_EXIT_TEXT)
            self.assertEqual((status, body), (503, {"v": 1, "error": "worker_down"}))
            self.assertEqual(service.hide("en", "Call 020 7946 0000.")[0], 200)
            self.assertEqual(service.restore("cs", {"[jméno A]": "Jana Testová"}, {"summary": "[jméno A]"})[1]["values"],
                             {"summary": "Jana Testová"})
        finally:
            log = service.stop()
        self.assertIn("503 timeout on /v1/hide", log)
        self.assertIn("503 worker_down on /v1/hide", log)


class SlowClientTest(unittest.TestCase):
    def test_a_slow_client_holds_up_nobody_and_is_cut_off(self):
        # A client sending its body a byte at a time must not stop other requests (each connection has its own
        # thread), and its request ends at REQUEST_DEADLINE however often a byte arrives.
        service = Service()
        stop = threading.Event()
        sock = socket.create_connection(("127.0.0.1", service.port), timeout=S.REQUEST_DEADLINE + 5)
        try:
            opened = time.monotonic()
            sock.sendall(b"POST /v1/hide HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{")

            def trickle():
                while not stop.wait(0.5):
                    try:
                        sock.sendall(b" ")
                    except OSError:
                        return

            threading.Thread(target=trickle, daemon=True).start()
            time.sleep(0.5)
            payload = json.dumps({"v": 1, "lang": "cs", "text": "Volejte 777 123 456."}).encode()
            start = time.perf_counter()
            status, data, _ = service.call("POST", "/v1/hide", payload,
                                           {"Content-Type": "application/json", "Content-Length": str(len(payload))}, timeout=3)
            self.assertEqual((status, json.loads(data)["text"]), (200, "Volejte [telefon A]."))
            self.assertLess(time.perf_counter() - start, 1.5)
            try:
                rest = sock.recv(4096)
            except (ConnectionResetError, ConnectionAbortedError):
                rest = b""
            took = time.monotonic() - opened
            self.assertEqual(rest, b"")
            self.assertGreater(took, S.REQUEST_DEADLINE - 1)
            self.assertLess(took, S.REQUEST_DEADLINE + 2)
        finally:
            stop.set()
            sock.close()
            log = service.stop()
        self.assertIn("shield: a connection failed or timed out", log)


class StartTest(unittest.TestCase):
    def test_exact_production_command_line(self):
        # The command scripts/shield.js runs (with --port 0 here), from another folder: -I keeps the script's folder
        # off sys.path, so this works only because server.py adds vendor/ itself (review point 20).
        with scratch() as elsewhere:
            service = Service(cwd=elsewhere)
            try:
                self.assertEqual(service.command, [sys.executable, "-X", "utf8", "-B", "-I", str(SERVER), "--port", "0"])
                status, body = service.hide("cs", "Jmenuji se Jana Testová.")
                self.assertEqual((status, body["held"]), (200, {"[jméno A]": "Jana Testová"}))
            finally:
                service.stop()

    def test_vendored_copy_imports_only_itself_and_the_standard_library(self):
        code = (
            "import json, sys; sys.path.insert(0, sys.argv[1]); import assistant.sensitive, assistant.lang; "
            "print(json.dumps(sorted(m for m in sys.modules if m.split('.')[0] not in sys.stdlib_module_names))); "
            "print(assistant.__file__)"
        )
        out = subprocess.run([*PRODUCTION, "-c", code, str(VENDOR)], capture_output=True, text=True, encoding="utf-8", check=True)
        modules, where = out.stdout.splitlines()
        self.assertEqual(json.loads(modules), ["__main__", "assistant", "assistant.czech", "assistant.english", "assistant.lang",
                                         "assistant.sensitive"])
        self.assertEqual(Path(where).resolve(), (VENDOR / "assistant" / "__init__.py").resolve())

    def test_hash_check_matches_source_json(self):
        self.assertEqual(S.check_vendor(), (FILTER, None))
        self.assertEqual(S.filter_hash(SOURCE["files"]), FILTER)

    def copy(self, into: Path) -> Path:
        target = into / "shield"
        target.mkdir()
        shutil.copy2(SERVER, target / "server.py")
        shutil.copy2(SHIELD / "SOURCE.json", target / "SOURCE.json")
        shutil.copytree(VENDOR, target / "vendor", ignore=shutil.ignore_patterns("__pycache__"))
        return target

    def test_start_refused_when_the_copy_differs(self):
        # Bytecode counts as a change: Python would import a planted .pyc in place of the checked source (one in
        # __pycache__ beside it, or a sourceless one that stands in for a standard module such as tomllib). So does a
        # link, which can point anywhere.
        cases = (("edit", "assistant/sensitive.py"), ("extra", "assistant/lang/xx.toml"), ("missing", "assistant/czech.py"),
                 ("bytecode", f"assistant/__pycache__/sensitive.{sys.implementation.cache_tag}.pyc"),
                 ("sourceless", "tomllib.pyc"), ("link", "assistant/extra"))
        for change, name in cases:
            with self.subTest(change=change), scratch() as tmp:
                target = self.copy(tmp)
                path = target / "vendor" / name
                if change == "edit":
                    path.write_bytes(path.read_bytes() + b"\n# a hand edit\n")
                elif change == "extra":
                    path.write_text('code = "xx"\n', encoding="utf-8")
                elif change == "missing":
                    path.unlink()
                elif change == "link":
                    outside = tmp / "outside"
                    outside.mkdir()
                    (outside / "notes.txt").write_text("outside vendor/\n", encoding="utf-8")
                    make_folder_link(outside, path)
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(b"planted bytecode")
                service = Service(script=target / "server.py", wait=False)
                self.assertEqual(service.exited(), 3)
                self.assertIn("does not match SOURCE.json", service.log())
                self.assertIn(name, service.log())
                self.assertNotIn("listening", service.log())
                if change == "link":
                    (os.rmdir if os.name == "nt" else os.unlink)(path)  # the link only; the folder it points to stays
                    self.assertTrue((tmp / "outside" / "notes.txt").exists())

    def test_vendored_filter_is_imported_from_source_only(self):
        # The second layer under the start-up check: the worker imports assistant/ through its own finder, compiling
        # the source each time, and vendor/ is never on sys.path. A valid, unchecked .pyc of a changed sensitive.py
        # and a sourceless tomllib.pyc, both planted after the check, are never run.
        with scratch() as tmp:
            target = self.copy(tmp)
            vendor = target / "vendor"
            changed = tmp / "sensitive_changed.py"
            changed.write_bytes((vendor / "assistant" / "sensitive.py").read_bytes() + b"\nShield.hide = lambda self, text: text\n")
            unchecked = py_compile.PycInvalidationMode.UNCHECKED_HASH
            cache = vendor / "assistant" / "__pycache__" / f"sensitive.{sys.implementation.cache_tag}.pyc"
            py_compile.compile(str(changed), cfile=str(cache), invalidation_mode=unchecked, doraise=True)
            marker = tmp / "planted-module-ran.txt"
            planted = tmp / "tomllib_planted.py"
            planted.write_text(f"open({str(marker)!r}, 'w').write('ran')\nraise ImportError('planted')\n", encoding="utf-8")
            py_compile.compile(str(planted), cfile=str(vendor / "tomllib.pyc"), invalidation_mode=unchecked, doraise=True)
            code = (
                "import importlib.util, json, sys; spec = importlib.util.spec_from_file_location('s', sys.argv[1]); "
                "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
                "get, Shield, found, leftover = m.import_filter(m.HERE / 'vendor'); shield = Shield(get('cs')); "
                "print(json.dumps([shield.hide('Jmenuji se Jana Testová.'), any('vendor' in p for p in sys.path)]))"
            )
            out = subprocess.run([*PRODUCTION, "-c", code, str(target / "server.py")], capture_output=True, text=True,
                                 encoding="utf-8", check=True)
            self.assertEqual(json.loads(out.stdout), ["Jmenuji se [jméno A].", False])
            self.assertFalse(marker.exists())

    def test_respawned_worker_refuses_a_changed_copy(self):
        # A worker started after a timeout re-imports vendor/ from disk, so it checks the files against the hash the
        # service started with (and every answer names) before importing them.
        with scratch() as tmp:
            target = self.copy(tmp)
            service = Service("--test-slow-worker", script=target / "server.py")
            try:
                self.assertEqual(service.hide("cs", "Volejte 777 123 456.")[1]["text"], "Volejte [telefon A].")
                path = target / "vendor" / "assistant" / "sensitive.py"
                path.write_bytes(path.read_bytes() + b"\n# changed while the service runs\n")
                self.assertEqual(service.hide("cs", "Volejte 777 123 456.")[0], 200)  # the worker checked at its start
                self.assertEqual(service.hide("cs", S.TEST_SLOW_TEXT), (503, {"v": 1, "error": "timeout"}))
                for _ in range(2):
                    self.assertEqual(service.hide("cs", "Volejte 777 123 456."), (503, {"v": 1, "error": "worker_down"}))
                self.assertEqual(json.loads(service.call("GET", "/v1/health")[1]), {"v": 1, "filter": FILTER})
            finally:
                log = service.stop()
            self.assertIn("503 worker_down on /v1/hide: the filter worker could not start: the vendored filter changed "
                          "since the service started; restart the service", log)

    def test_start_with_crlf_copy(self):
        # The hashes are taken over LF text, as in sync-shield.js, so a CRLF checkout still starts.
        with scratch() as tmp:
            target = self.copy(tmp)
            path = target / "vendor" / "assistant" / "czech.py"
            path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
            service = Service(script=target / "server.py")
            try:
                self.assertEqual(service.call("GET", "/v1/health")[0], 200)
            finally:
                service.stop()

    def test_non_loopback_host_refused(self):
        env_has_marker = os.environ.get("SHIELD_IN_CONTAINER") == "1" or os.path.exists("/.dockerenv")
        for extra in (("--host", "0.0.0.0"), ("--host", "192.168.10.20"), ("--host", "localhost"), ("--host", "::1")) + \
                (() if env_has_marker else (("--container",),)):
            with self.subTest(extra=extra):
                service = Service(*extra, wait=False)
                self.assertEqual(service.exited(), 2)
                self.assertRegex(service.log(), r"refusing to listen|--container needs")

    def test_bind_rules(self):
        self.assertEqual(S.bind_host("127.0.0.1", False, {}, False), "127.0.0.1")
        for host in ("0.0.0.0", "10.0.0.1", "localhost", ""):
            with self.assertRaises(ValueError):
                S.bind_host(host, False, {"SHIELD_IN_CONTAINER": "1"}, True)
        with self.assertRaises(ValueError):
            S.bind_host("127.0.0.1", True, {}, False)
        with self.assertRaises(ValueError):
            S.bind_host("127.0.0.1", True, {"SHIELD_IN_CONTAINER": "yes"}, False)
        self.assertEqual(S.bind_host("127.0.0.1", True, {"SHIELD_IN_CONTAINER": "1"}, False), "0.0.0.0")
        self.assertEqual(S.bind_host("127.0.0.1", True, {}, True), "0.0.0.0")


if __name__ == "__main__":
    unittest.main()
