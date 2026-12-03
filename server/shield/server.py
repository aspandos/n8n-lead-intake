"""The personal-data filter as a small local service (DESIGN-SHIELD.md 4.2 and the build spec's "Service API v1").

    python -X utf8 -B -I server/shield/server.py [--port 8077] [--host 127.0.0.1] [--container]

n8n sends a lead's message here before the Claude node and gets it back with stand-ins such as [jméno A] in place
of the details; after Claude it sends the summary and the reply draft here to get the details back by the policy
below. The filter itself is the insurer demo's, vendored unchanged in vendor/assistant/ (scripts/sync-shield.js,
SOURCE.json). What comes back, kind by kind, is decided in this file and never in the filter.

The service keeps nothing between calls and logs no body and no query: only start, stop and errors, each error by
its fixed code. The filter runs in a worker child process (this file with --worker), one request at a time, because
a thread cannot stop a regular expression that runs away (CPython's re holds the GIL): the main process waits at
most 2 s for an answer, then kills the worker, starts a new one and answers 503 timeout. Each worker checks the
vendored files against the hash the service started with before it imports them. HTTP is served one thread per
connection, so a client that sends slowly holds up nobody else. Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.machinery
import io
import json
import os
import queue
import re
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
API = 1
PORT = 8077
LOOPBACK = "127.0.0.1"
MAX_BODY = 65_536  # bytes; n8n sends at most 5000 characters of message
MAX_TEXT = 20_000  # characters, for the text to hide and for each value to restore
MAX_HELD = 200  # stand-ins in one restore
MAX_HELD_VALUE = 2_000  # characters per held value
# Stand-ins one hide may hold: the filter's letters run A to Z, AA to ZZ and AAA to ZZZ and then stop fitting the
# shape every other part of the chain checks, so a message with more details fails closed.
MAX_HIDDEN = 78
WORKER_TIMEOUT = 2.0  # seconds for one hide or restore; n8n gives up after 3
READY_TIMEOUT = 15.0  # seconds for a new worker to import the filter and warm up
REQUEST_DEADLINE = 5.0  # seconds from the connection for the request line, the headers and the body together
ROUTES = {"/v1/health": "GET", "/v1/hide": "POST", "/v1/restore": "POST"}
VALUE_KEYS = ("summary", "reply_draft")
# A stand-in as a held key: "[label X]", the label 1 to 40 signs, the letters one capital written 1 to 3 times.
STAND_IN = re.compile(r"\[([^\[\]\x00-\x1f\x7f]{1,40}) ([A-Z])\2{0,2}\]")
SURROGATE = re.compile("[\ud800-\udfff]")
# Any bracketed segment of a reply draft, for the stand-ins the restore could not read (invented or garbled).
BRACKETED = re.compile(r"\[[^\[\]]*\]")
# The letters of a possible stand-in without brackets in a reply draft, after a space, a dash or a colon: one capital
# written 1 to 3 times. Filter._bare looks at the words before them and leftover() decides.
BARE_LETTERS = re.compile(r"(?<=[ \t:–-])([A-Z])\1{0,2}\b")

# What comes back, per kind (build spec decision 6, review points 1, 7, 10 and 24). The summary lands in the stored
# row (poptavky.shrnuti), the team e-mail, the 07:30 report and the visitor's result page, so only the details a
# sales team needs to answer an inquiry come back; secrets and special-category data keep their stand-in there.
# Order and contract numbers ("reference") are business data in this demo. The reply draft never gets a detail
# back, because the team copies it to the customer and cleanDraft() strips only e-mails, links and "+" phones:
# every stand-in in it becomes DRAFT_MARKER. A kind missing here keeps its stand-in everywhere (and
# tests/test_server.py fails until the table names it).
POLICY = {
    # kind:          (summary,   reply_draft)
    "name": ("restore", "marker"),
    "email": ("restore", "marker"),
    "phone": ("restore", "marker"),
    "address": ("restore", "marker"),
    "location": ("restore", "marker"),
    "reference": ("restore", "marker"),
    "account": ("keep", "marker"),
    "card": ("keep", "marker"),
    "birth_number": ("keep", "marker"),
    "id_document": ("keep", "marker"),
    "birth_date": ("keep", "marker"),
    "plate": ("keep", "marker"),
    "secret": ("keep", "marker"),
    "income": ("keep", "marker"),
    "health": ("keep", "marker"),
    "personal": ("keep", "marker"),
}
# The label alone does not settle it: the filter sometimes files an account or a card under an allowlisted label (a
# whole cue phrase "přeplatek na účet 19-2000145399/0800" as an address, "5555 5555 5555 4444 03 27" or an English
# "account number 12345678" as a plain number). So a held value comes back only when the filter, run again on the
# value itself in either language, finds no kind outside the allowlist in it, and, for every kind but phone, when it
# holds no number shaped like an account, a card or a birth number: 8 or more digits in one run, 13 or more however
# they are split by spaces, dots or hyphens (a card, with or without its expiry; a card check sum would let a card
# with digits glued to it through), or the birth number's 6/3 or 6/4 shape with a slash, a space, a hyphen or nothing
# between. The value has lost its cue ("rodné číslo", "účet", "ID card"), and the filter files such numbers as a plain
# number or a phone when it does not know the cue, so two kinds get a shape of their own:
# - phone: only a phone's shape comes back (PHONE_SHAPE); "ID card number 123 456 789" and "Rodné číslo 525101 123"
#   are filed as phones and keep their stand-in.
# - reference: 7 or more digits come back only in an order number's shape (ORDER_SHAPE): letters joined to the digits
#   (OBJ-2026-04120) or a year before a dash or slash (2026-0412). A bare run of digits such as "účet číslo 7654321",
#   "account 1234567", "Číslo pojištěnce: 855101 1227" or an NHS number keeps its stand-in, and so does an order number
#   written as 7 or more plain digits.
NUMBER_IS_THE_DETAIL = frozenset({"phone"})
LONG_RUN = re.compile(r"\d{8,}")
SPLIT_RUN = re.compile(r"\d(?:[ .-]?\d)*+")
BIRTH_NUMBER_SHAPE = re.compile(r"(?<!\d)\d{6} ?[/ -]? ?\d{3,4}(?!\d)")
# The same with a separator, for phones: "602111333" is a phone written without spaces, "525101 123" no phone grouping.
SPLIT_BIRTH_NUMBER = re.compile(r"(?<!\d)\d{6} ?[/ -] ?\d{3,4}(?!\d)")
ORDER_SHAPE = re.compile(r"[^\W\d_][-/]?\d|\d[-/]?[^\W\d_]|(?<!\d)(?:19|20)\d\d[-/]\d{2,6}(?!\d)")
REFERENCE_DIGITS = 7
DRAFT_MARKER = {"cs": "(vynecháno)", "en": "(left out)"}
# Made-up details for the warm-up hide at start: the first lead must not pay for importing and compiling the filter.
WARM_UP = {
    "cs": "Dobrý den, jmenuji se Jana Testová, telefon 777 000 111, e-mail jana.testova@example.com.",
    "en": "Hello, my name is John Example, phone 020 7946 0000, email john.example@example.com.",
}
# --- what this service adds around the vendored filter on a hide (the gaps the probe of 9 Nov 2026 found) -------------
# The vendored filter stays unchanged (review point 10). Every rule here hides more, or moves a detail to a kind that
# keeps its stand-in in the summary; none hides less. A number with an international prefix that the filter held as
# a card is relabelled a phone (see the rules after the blind set below), and the restore still keeps it; a one-time
# code the filter held as a number is relabelled a password (the rules after the second blind set).
# - A number after an ID cue that the filter filed as a phone ("Číslo mého OP je 223 456 789", "ID card number 234 567
#   890") gets the ID label. The last cue before it in the same sentence decides, so "číslo pasu 345678912 a telefon
#   602 111 333" keeps the phone a phone.
# - Czech: a later form of a name the filter found ("Zdraví Jana Pokusná … zboží je pro Pokusnou") is hidden too: a
#   word with a capital whose stem is a found name word's and whose ending is a Czech case ending.
# - Going to hospital or for an operation in the first person ("jdu do nemocnice", "půjdu na operaci kyčle", "I am
#   going into hospital for heart surgery"), and "jsem nemocný", which the filter's health lists miss. "Jsme
#   nemocnice v Olomouci" (a hospital as the customer) and "dodáváme do nemocnice" stay.
# - An address that ran past a British postcode ("… Testbury TB2 9ZZ before Saturday") is cut back to the postcode,
#   when what follows starts with a small letter, holds no digit and no detail of its own.
# All patterns run on _fold(text): lower case, no diacritics, the same length as the text.
DOCUMENT_CUES = {
    "cs": re.compile(r"\b(?:op|obcansk\w*|obcank\w*|prukaz\w*|pas|pasu|pasem|cestovn\w* pas\w*|ridicsk\w*|ridicak\w*"
                     r"|doklad\w*)\b"),
    "en": re.compile(r"\b(?:passport|id card|identity card|id number|id no|national id|identity number"
                     r"|driv\w+ licen[cs]e|licen[cs]e|ssn|social security|national insurance|ni number)\b"),
}
BIRTH_NUMBER_CUES = {"cs": re.compile(r"\b(?:rodn\w* cisl\w*|rc\b|r\. ?c\.)"), "en": None}
PHONE_CUES = {
    "cs": re.compile(r"\b(?:tel\b|tel\.|telefon\w*|mobil\w*|volej\w*|zavolej\w*|volat|kontakt\w*|sms|whatsapp"
                     r"|cislo na (?:me|mne))"),
    "en": re.compile(r"\b(?:phone\w*|tel\b|tel\.|telephone|mobile|cell|call\w*|ring|text|sms|whatsapp|contact\w*)"),
}
CUE_REACH = 80  # signs before a phone stand-in that are read for its cue
# The end of the sentence before a stand-in: a full stop, "!" or "?" before a capital, a new line, or another stand-in.
SENTENCE_BREAK = re.compile(r"[.!?]\s+(?=[A-ZÀ-ÖØ-ÞĀ-Ž])|\n|\]")
NAME_ENDINGS = frozenset({"", "a", "e", "i", "o", "u", "y", "ou", "em", "ovi", "ove", "ova", "ovou", "eho", "emu",
                          "ym", "ych", "ymi", "ech", "um", "ach", "ami", "iho", "imu", "im"})
NAME_STEM = 3  # signs a stem needs at least, so "Ota" or "Ema" makes no stem
WORD = re.compile(r"[^\W\d_]{2,}")
HEALTH_EXTRA = {
    "cs": (
        r"\b(?:jdu|pujdu|jedu|pojedu|nastupuji|nastoupim|musim(?: jit| jet)?|odvezli (?:me|mne)|vezou (?:me|mne))"
        r"(?: \w+)? do nemocnice\b(?: na (?:operac|zakrok|vysetren|lecen)\w*(?: (?!(?:a|i|ale|takze|proto|tak|kdyz"
        r"|nebo|ze|abych|protoze)\b)[a-z]+)?)?",
        r"\b(?:jdu|pujdu|jedu|pojedu|musim|cekam|budu mit|objednan\w*|objednali (?:me|mne)) (?:\w+ )?na (?:operac"
        r"|zakrok)\w*(?: (?!(?:a|i|ale|takze|proto|tak|kdyz|nebo|ze|abych|protoze)\b)[a-z]+)?",
        r"\b(?:jsem|jsme)(?: \w+)? nemocn[yaie]\b|\bna neschopenc\w*",
    ),
    "en": (
        r"\b(?:i am|i['’]?m|i will be|i['’]ll be|i was|admitted)(?: \w+){0,2} (?:into|in|to) hospital\b(?: for (?:\w+ )"
        r"{0,2}(?:surgery|an operation|treatment|tests?|checks?))?",
        r"\b(?:i am|i['’]?m|i will be|i['’]ll be|i was|i have|i['’]ve|i had)(?: \w+){0,2} (?:surgery|an operation)\b"
        r"(?: on (?:my )?[a-z]+)?",
    ),
}
UK_POSTCODE = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]{1,2}\d[A-Za-z\d]? ?\d[A-Za-z]{2}(?![A-Za-z0-9])")
# What the filter takes past a postcode: a few signs, often cut inside a word ("EX1 2AB by Fri|day", "TB2 9ZZ,
# atten|tion"). It is cut off only when it and the text after it, read together, hold no detail, so a name the
# overrun ate into ("TB2 9ZZ, John E|xample") stays hidden.
ADDRESS_TAIL = re.compile(r"[ ,;:.)][^\n\[\]]{0,15}")
TAIL_CONTEXT = 40  # signs of the text after the stand-in read with the tail

# --- rules added after the blind set of 9 Nov 2026 (test/eval/messages-blind.json, DESIGN-SHIELD.md "Known gaps") -----
# Written for the kinds of miss that set showed, not for its messages; a second blind set, written after them, is
# their measure. They run whatever the filter's language, since Slovak, German and mixed text go to the Czech filter
# and an English signature often closes a Czech message. Patterns on _fold(text) unless named _CASED.
# - Health and personal phrases (a wheelchair user, a disability card, pregnancy, being treated for something, German
#   first-person health; a criminal record, a court judgment, distraint, bankruptcy) win any overlap, as the filter's
#   own ranks do. Income: an amount with "hrubého"/"čistého", or after "pracuji za", "I earn", "ich verdiene".
# - Kinds that come back in the summary (reference, name, e-mail, address) are added only where they overlap no
#   detail of a kept kind that the filter found itself, so a password with many digits stays a secret.
#   - reference: a code of letters and five or more digits (FV20260311, JD014600003GB), and a code after an order,
#     invoice, contract or tracking word ("smlouvu SML-77/2026", "Bestellung 4471-DE"), but no quantity ("order 300
#     glasses", "objednávka 12000 ks"), no size (900x1950mm) and no standard (EN12150).
#   - name: the words after a closing ("Díky, honza", "Regards, dan whitlock", "S pozdravem\nJan"), and one or two
#     capitalised words that end the message on their own ("… na e-mail. Tomáš"), unless they are a closing or a
#     courtesy word ("Spěchá", "Díky").
#   - e-mail written out ("jan.novak at example dot com", "(at)", "zavináč"); a German street address with its
#     postcode; a German date of birth after "Geburtsdatum" or "geboren".
# - A number written with an international prefix (+ or 00) that the filter held as a card gets the phone label: no
#   payment card number starts with 0 or +, so Claude reads a phone. It still keeps its stand-in in the summary,
#   because the restore reads the value again and the filter still calls it a card (_comes_back); letting it back is
#   a change to what the restore allows, left to the owner.
TITLE = r"(?:ing|mgr|mudr|mvdr|bc|dr|judr|phdr|rndr|doc|prof|mr|mrs|ms|miss|herr|frau)\.?\s+"
# A name word, with a hyphen for a double surname (Quintero-Hayes, Al-Dabbagh), and an initial before it ("S. Novak");
# both added after the second blind set (see below), as are "Best," as a closing and "Grüße" written with ß.
NAME_WORD = r"(?:[^\W\d_]['’])?[^\W\d_]{2,}(?:-[^\W\d_]{2,})?"  # O'Dwyer: after the third blind set
INITIAL = r"(?:[^\W\d_]\.[ \t]*)?"
CLOSING = (r"(?:s (?:pratelskym |srdecnym |uctivym )?pozdrav(?:em|om)|se srdecnym pozdravem|dekuji|dekujeme|dekuju"
           r"|dakujem|dakujeme|diky|dik|zdravim|(?:kind |best |warm |many )?regards|best wishes|(?:many )?thanks"
           r"|thank you|cheers|best(?=,[ \t]*\n)|(?:mit )?freundliche[n]? gru(?:ss|ß)e[n]?|(?:viele|liebe|beste|herzliche)"
           r" gru(?:ss|ß)e|mfg|lg)")
COURTESY = r"(?:\s+(?:moc|mockrat|predem|vam|vam moc|again|so much|very much|in advance|a lot|im voraus))?"
SIGNATURE_NAME = re.compile(r"(?<![\w])" + CLOSING + COURTESY + r"\s*[,!.]?\s+(?P<value>(?:" + TITLE + r")?" + INITIAL
                            + NAME_WORD + r"(?:[ \t]+[^\W\d_]\.)?(?:[ \t]+" + NAME_WORD + r"){0,2})[ \t]*(?=$|\n|[,|(<])")
LAST_NAME = re.compile(r"(?:[.!?]|\n)[ \t\n]*(?P<value>" + INITIAL + r"[^\W\d_]{2,20}(?:-[^\W\d_]{2,20})?(?:[ \t]+[^\W\d_]{2,20}"
                       r"(?:-[^\W\d_]{2,20})?)?)[ \t\n]*$")
NOT_A_NAME = frozenset({
    "za", "for", "you", "again", "moc", "mockrat", "predem", "vam", "in", "advance", "and", "so", "much", "very", "lot",
    "all", "everyone", "team", "tym", "vsem", "pane", "pani", "sir", "madam", "fur", "ihre", "hilfe", "im", "voraus",
    "dekuji", "dekujeme", "dekuju", "dakujem", "diky", "dik", "thanks", "thank", "thx", "regards", "best", "kind",
    "cheers", "pozdravem", "pozdravom", "zdravim", "ahoj", "cau", "ciao", "nazdar", "prosim", "prosime", "specha",
    "urgent", "asap", "nashle", "nashledanou", "dovidenia", "bye", "ok", "okay", "hello", "hi", "dobry", "den",
    "hezky", "pekny", "mfg", "lg", "danke", "gruss", "grusse", "hallo", "tschuss", "the", "and", "end", "konec",
    # A title left on its own once TITLE is stripped ("Ing." with no name after it).
    "ing", "mgr", "mudr", "mvdr", "bc", "dr", "judr", "phdr", "rndr", "doc", "prof", "mr", "mrs", "ms", "miss", "herr",
    "frau",
    # A firm's legal form ("Weinstube Muster GmbH" after a closing is a firm, not a person); after the second blind set.
    "gmbh", "ltd", "inc", "llc", "plc", "ag", "kg", "ohg", "sro", "spol", "corp", "sa", "bv", "oy", "ab",
})
LETTER_CODE = re.compile(r"(?<![\w@.+/#-])(?=[\w/-]*\d)(?=[\w/-]*[^\W\d_])[^\W_]\w*(?:[-/]\w+)*(?![\w@/-]|\.\w)")
NOT_A_CODE = re.compile(r"\d+(?:[x×]\d+)+(?:mm|cm|m|ml|l)?|(?:en|iso|din|csn|čsn|iec)[ -]?\d.*", re.I)
CODE_CUE = re.compile(
    r"\b(?:faktur\w*|fa|smlouv\w*|zmluv\w*|objednavk[ayuoe]\w*|zasilk\w*|poptavk\w*|reklamac\w*"
    r"|cislo (?:zasilky|objednavky|faktury|smlouvy|zakaznika|poptavky|reklamace)|zakaznicke cislo|invoice|inv|order"
    r"|contract|tracking(?: number| no\.?| code)?|parcel(?: number)?|consignment|customer (?:number|id|no\.?)"
    r"|bestellung\w*|rechnung\w*|auftrag\w*|vertrag\w*|kundennummer|sendungsnummer)"
    r"\s*(?:c\.|cislo|no\.?|nr\.?|number|nummer|#|:)?\s*"
    r"(?P<value>(?:[a-z]{1,5}[-/]?)?\d[\d/-]*\d(?:[-/]?[a-z]{1,3})?)"
    r"(?![\w@]|\.\w|\s*(?:ks|kus\w*|pcs|pieces|x\b|units?|glasses|sklenic\w*|stuck|stück))")
SPELLED_EMAIL = re.compile(
    r"(?<![\w.])[a-z0-9][a-z0-9._%+-]*\s*(?:\(at\)|\[at\]|\{at\}|\s(?:at|zavinac)\s)\s*[a-z0-9-]+"
    r"(?:(?:\s*(?:\(dot\)|\[dot\]|\{dot\})\s*|\s(?:dot|tecka)\s|\.)[a-z0-9-]+)*?"
    r"(?:\s*(?:\(dot\)|\[dot\]|\{dot\})\s*|\s(?:dot|tecka)\s|\.)(?:com|net|org|cz|sk|de|at|eu|uk|io|info|biz)\b")
DE_ADDRESS_CASED = re.compile(
    r"\b[A-ZÄÖÜ][a-zäöüß]+(?:-[A-ZÄÖÜ]?[a-zäöüß]+)*(?:straße|strasse|str\.|gasse|platz|allee|damm|weg|ufer|chaussee)"
    r"\s+\d{1,4}\s?[a-z]?\b(?:\s*,\s*(?:D-\s?)?\d{5}\s+[A-ZÄÖÜ][a-zäöüß]+(?:\s+[A-ZÄÖÜ][a-zäöüß]+)?)?")
DE_BIRTH_DATE = re.compile(
    r"\b(?:geburtsdatum|geboren(?: am)?|geb\.)(?:\s+(?:ist|am|der|den))*\s*:?\s*(?P<value>\d{1,2}\.\s?(?:\d{1,2}\.\s?"
    r"(?:19|20)?\d{2}|(?:januar|jaenner|februar|marz|maerz|april|mai|juni|juli|august|september|oktober|november"
    r"|dezember)\s+(?:19|20)\d{2}))")
HEALTH_ALL = (
    r"\b(?:jsem|je|jezdi\w*|sedi\w*|odkazan\w*|pohybuj\w*(?: se)?|som) na (?:invalidn\w* )?vozik\w*"
    r"|\binvalidn\w* vozik\w*|\bvozickar\w*",
    r"\b(?:prukaz\w* )?ztp(?:/p)?\b",
    r"\b(?:(?:je|jsem|som|jsme)(?: v| vo)? )?(?:v \w+ (?:mesici|tydnu|mesiaci|tyzdni) )?tehotenstv\w*|\btehotn\w*",
    r"\b(?:lecim|leci|lecil\w*|lieci\w*|liecim)(?: se| sa)? (?:s|se|na|z|zo) \w+",
    r"\b(?:i |she |he |we |my \w+ )?(?:use|uses|using|need|needs|am in|is in|in|on)(?: a)? wheelchair\b"
    r"|\bwheelchair users?\b|\bmobility scooter\b",
    r"\b(?:i am|i['’]m|she is|she['’]s|my \w+ is)(?: \w+){0,2} pregnant\b|\bpregnancy\b",
    r"\bich bin (?:diabetiker\w*|schwanger|krank|behindert|chronisch krank)\b"
    r"|\bich habe (?:diabetes|krebs|asthma|depressionen|epilepsie)\b|\brollstuhl\w*",
)
PERSONAL_ALL = (
    r"\b(?:(?:jsem|jsme|som|byl\w*) )?(?:po |ve |vo )?vykon\w* trestu\b",
    r"\b(?:ve|vo) vezeni\b|\btrestn\w* rejstri?k\w*|\b(?:jsem|som|byl\w*) (?:odsouzen\w*|trestan\w*|stihan\w*)\b"
    r"|\bexekuc\w*|\bexekutor\w*|\bosobni bankrot\w*|\boddluzen\w*",
    r"\bcriminal (?:record|conviction)s?\b|\bcounty court judg(?:e)?ments?\b|\bccjs?\b"
    r"|\b(?:i have been|i['’]ve been|i was|i am|i['’]m) (?:in prison|convicted|bankrupt|declared bankrupt)\b"
    r"|\bbankruptcy\b|\bdebt collectors?\b",
    r"\bvorstraf\w*|\bprivatinsolvenz\w*|\binsolvenz\w*|\bschufa\w*",
)
INCOME_ALL = (
    r"\b\d{1,3}(?:[  .]\d{3})+(?:,-)? ?(?:kc|czk|eur|€)(?: (?:hrub\w*|cist\w*))(?: (?:mesicne|rocne|za mesic"
    r"|mesacne))?",
    r"\b(?:pracuji za|pracuju za|pracujem za|vydelavam|vydelam|beru|mam plat|muj plat je|moje mzda je|zarabam)\s+"
    r"(?:asi |cca |kolem |okolo )?\d{1,3}(?:[  .]\d{3})*(?:,-)? ?(?:kc|czk|eur|€|tisic)(?: (?:hrub\w*|cist\w*))?"
    r"(?: (?:mesicne|rocne|mesacne))?",
    r"\b(?:i earn|i make|my salary is|my income is|i get paid|i take home|salary of|income of)\s+"
    r"(?:about |around |roughly )?[£$€]?\s?\d[\d,.]*k?(?: (?:a|per) (?:month|year|week|annum))?",
    r"\b(?:ich verdiene|mein (?:gehalt|einkommen) (?:ist|betragt))\s+(?:etwa |ca\. )?\d[\d.]*(?: ?(?:€|eur|euro))"
    r"(?: (?:brutto|netto))?(?: (?:im monat|monatlich|im jahr))?",
    # After the second blind set: an amount named as a scholarship, pension, salary or benefit, and an amount after
    # "I live on", "dostávám", "lebe von" (a currency is needed, so "I get 20 % off" stays).
    r"\b\d{1,3}(?:[  .,]\d{3})*(?:[.,]\d{1,2})? ?(?:kc|czk|eur|euro|€|£|\$|usd|gbp)(?: (?:a|per) (?:month|year|week)"
    r"| monthly| yearly| mesicne| mesacne| rocne| monatlich)? (?:scholarship|stipend|pension|salary|wages?|benefits?"
    r"|allowance|income|stipendi\w*|duchod\w*|plat|platu|mzd\w*|prijem|prijmu|davk\w*|rente|gehalt|lohn|bafog"
    r"|einkommen)\b",
    r"\b(?:i live on|i get|i receive|living on|i survive on|my (?:pension|salary|income|wage|benefit|scholarship"
    r"|stipend) is|dostavam|pobiram|poberam|zijem z|ziju z|zijem zo|lebe von|bekomme|meine rente (?:ist|betragt))\s+"
    r"(?:about |around |only |roughly |jen |len |asi |cca |nur |etwa )?[£$€]?\s?\d[\d  .,]*\s?(?:kc|czk|eur|euro|€"
    r"|£|usd|gbp)(?: (?:a|per) (?:month|year|week)| monthly| mesicne| mesacne| monatlich)?",
)

# --- rules added after the second blind set of 9 Nov 2026 (test/eval/messages-blind-2.json, DESIGN-SHIELD.md) ------
# Written for the kinds of miss that set showed, not for its messages; a third blind set, written after them, is their
# measure. Same terms as the rules above: any filter language, and kinds that come back only where they overlap no
# detail of a kept kind.
# - A one-time code, PIN or TAN right after its cue ("přišel kód", "one-time code", "PIN:") is a password: one the
#   filter held as an order number gets the password label (_after_hide), so the summary never gets it back, and one
#   it missed is added as a password.
# - Names: the words after a contact or delivery cue ("Contact: Ellie Novak,", "Ship to:\n…"), before a birth, ID or
#   residence cue ("Peter Novak, dátum narodenia …"), after "name … is", and a line of two or three capitalised words
#   right above an address line. A job title ("Geschäftsführerin", "Senior SEO Strategist") is never taken as a name.
# - Addresses: a street and number with its city, the street opening with a preposition (Za, Nad, Pod, Am, Im …), its
#   number written with a slash, a postcode, or the city on the next line (so "Vázy 3, Sklenice 12" stays); a US city,
#   state and ZIP; a P.O. box with its place. A Slovak plate after a car cue. A phone after its cue written with a
#   slash or brackets ("Tel. 09131 / 88 42 07").
# - Health: hearing, sight and walking aids and conditions, an allergy, a named illness after "mám", "I have",
#   "diagnosed with", an operation or stroke before "na vozíku", German operations and crutches.
OTP_CUE = (r"\b(?:(?:jednorazov|overovac|potvrzovac|bezpecnostn|autorizacn|prihlasovac|aktivacn|sms)\w* kod\w*"
           r"|kod\w* (?:z|ze|zo) (?:sms|e-?mailu|aplikac\w*)|(?:prisel|prisla|prisiel|poslali|poslal|dostal\w*|zadal\w*"
           r"|zadavam|zadam|opsal\w*) (?:mi |mne |nam )?(?:sms )?kod\w*|pin(?: kod\w*| code)?|otp|tan|passcode"
           r"|(?:one[- ]time|verification|security|confirmation|login|sms|auth\w*|2fa|access|activation|reset"
           r"|password reset) (?:pass)?code|(?:one[- ]time|verification|security) (?:pin|number|password)"
           r"|kod\w* (?:pro|na) obnov\w*(?: hesla)?|bestatigungscode|sicherheitscode|einmalcode|einmalpasswort"
           r"|freischaltcode|reset-code)")
# After the third blind set: a few short words may stand between the cue and the code ("the reset code you sent was
# 553920", "kód, který mi přišel, je 4471"), but no other word, so "the PIN badge is 1234" stays.
OTP_GAP = (r"(?:,?[ \t]+(?:you|we|they|i|that|which|just|sent|sent me|got|received|arrived|came|by|sms|e-?mail|ktery"
           r"|ktera|co|mi|mne|nam|jste|jsi|poslali|poslal|prisel|prisla|dostal\w*|z|ze|byl|byla|bylo|was|is),?){0,5}")
OTP_AFTER = OTP_GAP + r"[ \t]*(?:[:=]|je|is|ist|lautet|zni|znie|was)?[ \t]*[\"„“']?[ \t]*"
OTP_BEFORE = re.compile(OTP_CUE + OTP_AFTER + r"$")  # the text before a stand-in ends with the cue
OTP_VALUE = re.compile(OTP_CUE + OTP_AFTER + r"(?P<value>[a-z0-9]{4,10})(?![\w@/-]|\.\w)")
JOB_WORD = re.compile(r"(?:jednatel|reditel|riaditel|majitel|konatel|asistent|manazer|vedouc|referent|sekretar|ucetn"
                      r"|geschaftsfuhr|inhaber|leiter|prokurist|sachbearbeit|koordinator|architekt|inzenyr|recepcn"
                      r"|zastupc)\w*|(?:owner|director|manager|founder|ceo|cto|cfo|coo|assistant|secretary|consultant"
                      r"|strategist|specialist|officer|head|lead|senior|junior|designer|architect|engineer|coordinator"
                      r"|sales|marketing|support|purchasing|procurement|buyer|accountant)s?")
CUE_NAME = re.compile(r"\b(?:contact(?: person)?|kontakt(?:ni osoba)?|kontaktperson|ship to|deliver to|send to|bill to"
                      r"|attn\.?|attention|recipient|prijemce|adresat|odesilatel|objednatel|full name|your name"
                      r"|customer name|jmeno(?: a prijmeni)?|meno(?: a priezvisko)?|ansprechpartner\w*|empfanger)\s*:"
                      r"[ \t]*\n?[ \t]*(?P<value>(?:" + TITLE + r")?" + INITIAL + NAME_WORD + r"(?:[ \t]+" + NAME_WORD
                      + r"){0,2})[ \t]*(?=$|\n|[,;|(<]|[ \t]+(?:\+|\d))")
NAME_BEFORE_CUE = re.compile(
    r"(?<![\w.-])(?P<value>" + NAME_WORD + r"(?:[ \t]+" + NAME_WORD + r"){1,2})[ \t]*,[ \t]*(?=nar\.|narozen\w*"
    r"|narodena|narodeny|datum narozeni|datum narodenia|born|dob\b|date of birth|d\.o\.b|geb\.|geboren|geburtsdatum"
    r"|rodne cislo|r\.\s?c\.|rc\b|bytem|bydlist\w*|bydlisk\w*|trvale bytem|trvaly pobyt|wohnhaft|resident at"
    r"|cislo op|op\b|passport)")
NAMED_AS = re.compile(r"\bname\b[^.\n]{0,25}?\bis[ \t]+(?P<value>" + NAME_WORD + r"(?:[ \t]+" + NAME_WORD + r"){0,2})")
NAME_LINE_CASED = re.compile(r"[ \t]*(?:(?i:" + TITLE + r"))?" + INITIAL + NAME_WORD + r"(?:[ \t]+" + NAME_WORD
                             + r"){1,2}[ \t]*")
UPPER, LOWER = "A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽÄÖÜĽĹŔÔ", "a-záčďéěíňóřšťúůýžäöüßľĺŕô"
STREET_CASED = re.compile(
    rf"(?<![\w-])(?!(?:Adresa|Adresy|Adresu|Address|Adresse|Anschrift|Bydliště|Bydlisko|Bytem|Bývam|Bydlím|Wohnhaft"
    rf"|Lieferadresse|Rechnungsadresse)\b)"
    rf"(?P<prep>(?:Za|Nad|Pod|Na|U|K|Ke|V|Ve|Před|Pred|Mezi|Při|Pri|Proti|Am|An der|Auf der|Auf dem|Im"
    rf"|In der|Zum|Zur|Unter den|Hinter der|Bei der)[ \t]+)?[{UPPER}][{LOWER}]+(?:-[{UPPER}]?[{LOWER}]+)?"
    rf"(?:[ \t]+(?!(?i:na|do|za|nad|pod|u|v|ve|k|ke|z|ze|o|po|pro|pri|při|an|am|im|in|zu|auf|bei|nach|to|at|on)\b)"
    rf"[{UPPER}{LOWER}][{LOWER}]+){{0,2}}[ \t]+\d{{1,4}}(?P<slash>/\d{{1,4}})?[ \t]?[a-z]?"
    rf"(?:[ \t]*,[ \t]*|(?P<line>[ \t]*\n[ \t]*))(?P<postcode>(?:D-[ \t]?)?\d{{5}}[ \t]+|\d{{3}}[ \t]\d{{2}}[ \t]+)?"
    rf"(?!(?:Stück|Stuck|Kusů|Kusu|Kus|Ks|Euro|Eur|Kč|Pcs|Pieces|Stk)\b)"
    rf"[{UPPER}][{LOWER}]+(?:[ \t-]+(?:nad[ \t]+|pod[ \t]+|an der[ \t]+|am[ \t]+)?[{UPPER}][{LOWER}]+)?(?![\w-])")
# A first word that makes the line an order, a size or a quantity, not a street.
NOT_A_STREET = re.compile(r"(?:objedn|faktur|zakazk|smlouv|zmluv|cislo|cena|model|typ|rozmer|termin|dodani|dodavk"
                          r"|bestell|rechnung|liefer|menge|anzahl|auftrag|order|invoice|delivery|quantity|vaz|sklenic"
                          r"|karaf|pohar|polic|ks|kus|stuck)\w*")
US_CITY_ZIP_CASED = re.compile(r"(?<![\w-])[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+){0,2},[ \t]*[A-Z]{2}[ \t]+\d{5}(?:-\d{4})?(?!\d)")
PO_BOX_CASED = re.compile(r"(?<![\w])(?i:p\.?[ \t]?o\.?[ \t]?box|po[ \t]box|post office box|postfach|p\.[ \t]?o\.[ \t]?b\."
                          r"|po[sš]tovn[ií] p[rř]ihr[aá]dk[ay])[ \t]*\d{1,6}(?:[ \t]*,[ \t]*[A-ZÀ-Ž][^\W\d_]*(?:[ \t]+"
                          r"[A-ZÀ-Ž][^\W\d_]*){0,2}){0,3}")
PHONE_CUED = re.compile(r"\b(?:tel|telefon\w*|mobil\w*|mob|handy|fon|phone|cell|mobile|whatsapp|fax)\b\.?[ \t]*[:.]?"
                        r"[ \t]*(?P<value>(?:\+|00)?\(?\d[\d \t/().-]{5,20}\d)(?!\d)")
SK_PLATE_CASED = re.compile(r"(?<![\w-])[A-Z]{2}[ -]?\d{3}[ -]?[A-Z]{2}(?![\w-])")
PLATE_CUE = re.compile(r"\b(?:spz|ecv|evc|znack\w*|registrac\w*|plate|registration|reg\.|kennzeichen|nummernschild"
                       r"|auto\w*|vuz|vozidl\w*|car|vehicle|van|dodavk\w*)\b")
PLATE_REACH = 60  # signs before a plate read for its cue
HEALTH_SECOND = (
    r"\bhard of hearing\b|\b(?:partially|profoundly) (?:deaf|sighted)\b|\bvisually impaired\b|\bhearing aids?\b"
    r"|\b(?:i am|i['’]m|she is|she['’]s|he is|he['’]s|i went) (?:\w+ )?deaf\b|\bon crutches\b|\bwalking (?:stick|frame)\b"
    r"|\ballergic to \w+",
    r"\b(?:i have|i['’]ve got|she has|he has|my \w+ has|diagnosed with|suffer(?:s|ing)? from) (?:type \d )?(?:diabetes"
    r"|epilepsy|cancer|asthma|arthritis|dementia|parkinson['’]?s|multiple sclerosis|ptsd|adhd|autism|coeliac disease"
    r"|celiac disease|crohn['’]?s|heart (?:disease|failure)|long covid)\b",
    r"\balergi\w* na \w+|\balergick\w* na \w+|\bnedoslychav\w*|\bneslysic\w*|\bnevidom\w*|\bslabozrak\w*"
    r"|\bnaslouchadl\w*|\bo berlich\b|\bpo (?:mrtvic\w*|infarkt\w*|urazu|operaci(?: \w+)?|transplantac\w*|chemoterapi\w*)"
    r"(?: na (?:invalidn\w* )?vozik\w*)?",
    r"\b(?:mam|ma|mame|trpim|trpi|mal\w*) (?:cukrovk\w*|diabetes|epilepsi\w*|rakovin\w*|astma|alzheimer\w*|parkinson\w*"
    r"|deprese|depresi\w*|roztrousen\w* skleroz\w*|celiaki\w*)\b",
    r"\b[a-z]{3,}-op\b|\bnach (?:einer|meiner|der|dem) (?:[a-z]+-)?(?:op|operation)\b|\b(?:an|auf|mit) krucken\b"
    r"|\bgehhilfe\b|\brollator\w*|\bschwerhorig\w*|\bgehorlos\w*|\ballergi\w* gegen \w+|\bschwanger\w*"
    r"|\b(?:herzinfarkt|schlaganfall|bandscheibenvorfall|chemotherapie|dialyse)\w*|\bdiabetiker\w*",
    # After the third blind set: a German compound operation ("Rückenoperation"), a test result after its illness.
    r"\b[a-z]{3,}operation\b|\b(?:hiv|covid|hepatitid\w*|hepatitis)[ -](?:positive|pozitivn\w*|negative|negativn\w*)\b",
)

# --- rules added after the third blind set of 9 Nov 2026 (test/eval/messages-blind-3.json, DESIGN-SHIELD.md) --------
# Same terms again; a fourth blind set, written while these were written and read only after, is their measure.
# - reference: a code after "č.", "No.", "Nr." or "#" with four or more digits ("ta č. 7731"); a code a few words after
#   an order or invoice word, after "je", "is" or "byla" ("Číslo objednávky z minulého roka je 2025/118"), but no sum;
#   capitals, a hyphen and four or more digits ("PT-3302") unless a model or type word stands before it; a year, a
#   slash and three or more digits ("2025/118").
# - address: an Irish Eircode with the town before it. personal: an eviction, unpaid rent, debts.
# - A word that only leads into a detail ("Som", "Adresa", "Contact") is never taken into the name or street after it.
NUMBER_SIGN_CODE = re.compile(r"(?:\b(?:c|no|nr)\.|#)[ \t]*(?P<value>(?:[a-z]{1,4}[-/]?)?\d{4,}(?:[-/][a-z0-9]+)*)"
                              r"(?![\w@/-]|\.\w|[ \t]*(?:kc|czk|eur|€|,-|ks|kus\w*|pcs))")
CODE_CUE_GAP = re.compile(
    r"\b(?:objednavk\w*|objednavok|faktur\w*|smlouv\w*|zmluv\w*|zasilk\w*|order|invoice|contract|bestellung\w*"
    r"|rechnung\w*|auftrag\w*)(?:[ \t]+(?!(?:je|is|ist|byla|bylo|byl|was|bola|bol|lautet)\b)[a-z]+){1,4}[ \t]+"
    r"(?:je|is|ist|byla|bylo|byl|was|bola|bol|lautet)(?:[ \t]+(?:ta|ten|to|the|cislo))?[ \t]*(?:c\.|no\.|nr\.|#|:)?"
    r"[ \t]*(?P<value>(?:[a-z]{1,5}[-/]?)?\d[\d/-]*\d(?:[-/]?[a-z]{1,3})?)"
    r"(?![\w@]|\.\w|[ \t]*(?:kc|czk|eur|€|,-|ks|kus\w*|pcs|x\b))")
CAPS_CODE_CASED = re.compile(r"(?<![\w/-])[A-Z]{2,4}-\d{4,}(?:-[A-Z0-9]+)?(?![\w/-])")
NOT_CAPS_CODE = re.compile(r"\b(?:model\w*|typ\w*|type|art\.?|artikel\w*|produkt\w*|product|item|sku|norm\w*"
                           r"|standard)\W*$")
YEAR_CODE = re.compile(r"(?<![\w/.-])(?:19|20)\d\d/\d{3,6}(?![\w/-])")
EIRCODE_CASED = re.compile(r"(?<![\w-])(?:[A-Z][a-z]+[ \t]+)?[ACDEFHKNPRTVWXY]\d{2}[ \t]?(?=[0-9A-Z]*\d)(?=[0-9A-Z]*[A-Z])"
                           r"[0-9ACDEFHKNPRTVWXY]{4}(?![\w-])")
PERSONAL_THIRD = (
    r"\bevict\w*|\bunpaid rent\b|\brent arrears\b|\bin arrears\b|\b(?:i am|i['’]m|we are|we['’]re) in debt\b"
    r"|\bpayday loans?\b|\bdluh\w*|\bdluz\w*|\bnesplac\w*|\bschulden\w*|\braumungsklage\w*|\bzwangsraumung\w*",
)
LEAD_WORDS = frozenset({"som", "jsem", "je", "sme", "jsme", "ich", "bin", "am", "im", "my", "i", "adresa", "address",
                        "adresse", "anschrift", "kontakt", "contact", "jmenuji", "menujem", "volam", "heisse", "name"})

# Test-only triggers, honoured only by a worker started with --test-slow (server.py --test-slow-worker). The
# production command never sets it and no HTTP input can: it is a command-line switch of the process.
TEST_SLOW_TEXT = "test: slow pattern"
TEST_EXIT_TEXT = "test: worker exit"


def log(line: str) -> None:
    """One log line. Callers pass fixed text and codes only, never anything from a request."""
    sys.stderr.write(f"shield: {line}\n")
    sys.stderr.flush()


class Refused(Exception):
    def __init__(self, status: int, code: str, why: str = ""):
        super().__init__(code)
        self.status, self.code, self.why = status, code, why


def _plain(text: str) -> str:
    """Lower case without diacritics, to compare the start of a word with a label's."""
    return "".join(sign for sign in unicodedata.normalize("NFD", text.lower()) if not unicodedata.combining(sign))


def _fold(text: str) -> str:
    """_plain sign by sign, keeping the length, so a match on it has the text's positions."""
    return "".join(plain if len(plain := _plain(sign)) == 1 else sign for sign in text)


def name_stems(word: str) -> set[str]:
    """The stems a Czech name word declines from: without its last vowel ("Pokusná" → pokusn), and without a
    fleeting e ("Vzorek" → vzork, "Karel" → karl). Only stems of NAME_STEM signs or more."""
    plain = _plain(word)
    stems = {plain[:-1] if plain[-1:] in "aeiouy" else plain}
    if re.search(r"e[a-z]$", plain):
        stems.add(plain[:-2] + plain[-1])
    return {stem for stem in stems if len(stem) >= NAME_STEM}


def private_number(value: str) -> bool:
    """Whether a value holds a number shaped like an account, a card or a birth number (see NUMBER_IS_THE_DETAIL)."""
    if LONG_RUN.search(value) or BIRTH_NUMBER_SHAPE.search(value):
        return True
    return any(sum(sign.isdigit() for sign in run.group(0)) >= 13 for run in SPLIT_RUN.finditer(value))


def phone_shape(value: str) -> bool:
    """Whether a held phone looks like a phone: international (+ or 00, then 8 to 15 digits), with a trunk 0 (UK,
    Slovak; 9 to 13 digits) or a Czech national number (9 digits, first digit 2 to 9), and not the birth number's
    split shape."""
    start = re.search(r"[+\d]", value)
    if start is None:
        return False
    number = value[start.start():].strip()
    digits = re.sub(r"\D", "", number)
    if SPLIT_BIRTH_NUMBER.search(number):
        return False
    if number.startswith("+") or number.startswith("00"):
        return 8 <= len(digits.removeprefix("00") if number.startswith("00") else digits) <= 15
    if number.startswith("0"):
        return 9 <= len(digits) <= 13
    return len(digits) == 9 and digits[0] in "23456789"


def order_shape(value: str) -> bool:
    """Whether a held reference may come back: under 7 digits, or an order number's shape (see ORDER_SHAPE)."""
    return sum(sign.isdigit() for sign in value) < REFERENCE_DIGITS or bool(ORDER_SHAPE.search(value))


def letter_code(value: str) -> bool:
    """Whether a run of letters and digits is an order, invoice or tracking code: five or more digits and a letter,
    and not a size (900x1950mm) or a standard (EN12150)."""
    digits = sum(sign.isdigit() for sign in value)
    return (digits >= 5 and any(sign.isalpha() for sign in value) and len(value) <= 24
            and not NOT_A_CODE.fullmatch(value))


def code_after_cue(value: str) -> bool:
    """Whether what follows an order, invoice or contract word is a code: three or more digits with a letter or a
    separator, or five or more digits."""
    digits = sum(sign.isdigit() for sign in value)
    return digits >= 5 or (digits >= 3 and any(sign.isalpha() or sign in "-/" for sign in value))


def signature_name(value: str) -> bool:
    """Whether the words after a closing, or alone at the end of a message, may be a name: none of them is a
    closing or courtesy word (NOT_A_NAME) or a job title (JOB_WORD)."""
    words = re.findall(r"[^\W\d_]+", re.sub(r"^" + TITLE, "", _plain(value).strip()))
    return bool(words) and not any(word in NOT_A_NAME or JOB_WORD.fullmatch(word) for word in words)


def job_title(line: str) -> bool:
    """Whether a line holds a job title word ("Geschäftsführerin", "asistentka ředitele", "Senior SEO Strategist")."""
    return any(JOB_WORD.fullmatch(word) for word in re.findall(r"[^\W\d_]+", _plain(line)))


def capitalised_run(value: str, last: bool) -> str:
    """The run of words with a capital at the end (last=True) or the start of a value: "je Jana Malá" → "Jana Malá"."""
    words = value.split()
    run = []
    for word in reversed(words) if last else words:
        if not word[:1].isupper():
            break
        run.append(word)
    return " ".join(reversed(run) if last else run)


def name_part(value: str) -> str:
    """A name candidate without the words that only lead into it ("Som Martin Hronec" → "Martin Hronec")."""
    words = value.split()
    while words and _plain(words[0]).strip(".,:;") in LEAD_WORDS:
        words.pop(0)
    return " ".join(words)


def otp_code(value: str) -> bool:
    """Whether what follows a one-time code cue is a code: four or more digits, or three digits with a letter."""
    digits = sum(sign.isdigit() for sign in value)
    return digits >= 4 or (digits >= 3 and any(sign.isalpha() for sign in value))


def phone_digits(value: str) -> bool:
    """Whether a number after a phone cue has a phone's length (7 to 15 digits) and is no date (12.03.1985)."""
    return 7 <= sum(sign.isdigit() for sign in value) <= 15 and not re.fullmatch(r"\d{1,2}\.\d{1,2}\.\d{2,4}", value)


# --- the vendored filter's hash (the same algorithm as scripts/sync-shield.js) ----------------------------------------

def _is_link(path: Path) -> bool:
    return path.is_symlink() or (hasattr(os.path, "isjunction") and os.path.isjunction(path))


def vendor_hashes(vendor: Path) -> dict[str, str]:
    """{path under vendor/: SHA-256 of its LF text} for everything under vendor/, with nothing left out. Bytecode (a
    __pycache__ folder, a .pyc anywhere) could be imported in place of the source it claims to come from, and a link
    (symbolic, or a Windows junction) can point anywhere, so each is an entry of its own that SOURCE.json never lists:
    the copy then no longer matches and the service does not start. Links are not followed."""
    if _is_link(vendor):
        return {".": "link"}
    entries = {}
    folders = [vendor] if vendor.is_dir() else []
    while folders:
        with os.scandir(folders.pop()) as listing:
            for entry in listing:
                path = Path(entry.path)
                name = path.relative_to(vendor).as_posix()
                if _is_link(path):
                    entries[name] = "link"
                elif entry.is_dir(follow_symlinks=False):
                    if entry.name == "__pycache__":
                        entries[f"{name}/"] = "bytecode folder"
                    folders.append(path)
                else:
                    entries[name] = hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
    return dict(sorted(entries.items()))


def filter_hash(files: dict[str, str]) -> str:
    lines = [f"{files[path]}  {path}" for path in sorted(files)]
    return hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8")).hexdigest()


def check_vendor(here: Path = HERE) -> tuple[str | None, str | None]:
    """(filter hash, None) when vendor/ matches SOURCE.json, else (None, what is wrong)."""
    try:
        record = json.loads((here / "SOURCE.json").read_text(encoding="utf-8"))
        want = dict(record["files"])
    except (OSError, ValueError, KeyError, TypeError):
        return None, "cannot read SOURCE.json; run node scripts/sync-shield.js"
    have = vendor_hashes(here / "vendor")
    wrong = sorted(path for path in set(want) | set(have) if want.get(path) != have.get(path))
    if wrong:
        return None, (f"the vendored filter does not match SOURCE.json ({', '.join(wrong)}); refusing to start. "
                      "Every file under vendor/ counts, bytecode and links included. Never edit vendor/ by hand: "
                      "run node scripts/sync-shield.js --check")
    got = filter_hash(have)
    if got != record.get("filter"):
        return None, "SOURCE.json's filter hash does not fit its file hashes; refusing to start"
    return got, None


def bind_host(host: str, container: bool, env, dockerenv: bool) -> str:
    """The address to listen on: 127.0.0.1, or every interface inside a container only (review point 21)."""
    if container:
        if not (dockerenv or env.get("SHIELD_IN_CONTAINER") == "1"):
            raise ValueError("--container needs /.dockerenv or SHIELD_IN_CONTAINER=1; refusing to listen on every interface")
        return "0.0.0.0"
    if host != LOOPBACK:
        raise ValueError(f"refusing to listen on {host}: only {LOOPBACK}, unless --container inside a container")
    return host


# --- reading a request ------------------------------------------------------------------------------------------------

def _unique(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate key")
        out[key] = value
    return out


def _no_constant(_name):
    raise ValueError("NaN and Infinity are no JSON")


def parse_body(raw: bytes):
    """The JSON of a body. A lone surrogate, encoded in the bytes or as a \\u escape, is bad_text."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        try:
            raw.decode("utf-8", "surrogatepass")
        except UnicodeDecodeError:
            raise Refused(400, "bad_json") from None
        raise Refused(400, "bad_text") from None
    try:
        data = json.loads(text, object_pairs_hook=_unique, parse_constant=_no_constant)
        surrogate = has_surrogate(data)
    except (ValueError, RecursionError):
        raise Refused(400, "bad_json") from None
    if surrogate:
        raise Refused(400, "bad_text")
    return data


def has_surrogate(value) -> bool:
    if isinstance(value, str):
        return bool(SURROGATE.search(value))
    if isinstance(value, list):
        return any(has_surrogate(item) for item in value)
    if isinstance(value, dict):
        return any(has_surrogate(key) or has_surrogate(item) for key, item in value.items())
    return False


def _common(data, keys: set[str]) -> str:
    if not isinstance(data, dict) or set(data) != keys:
        raise Refused(400, "bad_field")
    if type(data["v"]) is not int or data["v"] != API:  # True == 1 in Python, so the type is checked too
        raise Refused(400, "bad_field")
    if data["lang"] not in ("cs", "en"):
        raise Refused(400, "bad_field")
    return data["lang"]


def hide_request(data) -> dict:
    lang = _common(data, {"v", "lang", "text"})
    if not isinstance(data["text"], str):
        raise Refused(400, "bad_field")
    if len(data["text"]) > MAX_TEXT:
        raise Refused(413, "too_large")
    return {"op": "hide", "lang": lang, "text": data["text"]}


def restore_request(data) -> dict:
    lang = _common(data, {"v", "lang", "held", "values"})
    held, values = data["held"], data["values"]
    if not isinstance(held, dict) or not isinstance(values, dict):
        raise Refused(400, "bad_field")
    if len(held) > MAX_HELD:
        raise Refused(413, "too_large")
    for token, value in held.items():
        shape = STAND_IN.fullmatch(token)
        if not shape or shape.group(1) != shape.group(1).strip() or not isinstance(value, str):
            raise Refused(400, "bad_field")
        if len(value) > MAX_HELD_VALUE:
            raise Refused(413, "too_large")
    for key, value in values.items():
        if key not in VALUE_KEYS or not isinstance(value, str):
            raise Refused(400, "bad_field")
        if len(value) > MAX_TEXT:
            raise Refused(413, "too_large")
    return {"op": "restore", "lang": lang, "held": held, "values": values}


# --- the worker: the filter in a child process ----------------------------------------------------------------------

class _WindowsJob:
    """A Windows job object that ends its processes when its last handle closes. Only this process holds a handle (it
    is not inherited), so every worker in the job ends when this process ends, however it ends: a kill
    (TerminateProcess, what Node's child.kill() does) runs no handler here, and a worker stuck in a runaway pattern
    never reads the end of its input. In a container on Linux the service is PID 1, and the kernel ends every other
    process when PID 1 ends; on a bare Linux host a worker stuck at that moment outlives a killed service."""

    KILL_ON_JOB_CLOSE = 0x2000
    EXTENDED_LIMIT_INFORMATION = 9
    SET_QUOTA_AND_TERMINATE = 0x0100 | 0x0001

    def __init__(self):
        import ctypes
        from ctypes import wintypes

        class Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                        ("SchedulingClass", wintypes.DWORD)]

        class Extended(ctypes.Structure):
            _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", ctypes.c_ulonglong * 6),
                        ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

        self.ctypes = ctypes
        k = self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateJobObjectW.restype = wintypes.HANDLE
        k.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
        k.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
        k.OpenProcess.restype = wintypes.HANDLE
        k.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        k.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
        k.CloseHandle.argtypes = (wintypes.HANDLE,)
        self.handle = k.CreateJobObjectW(None, None)
        if not self.handle:
            raise OSError(ctypes.get_last_error(), "CreateJobObjectW failed")
        info = Extended()
        info.BasicLimitInformation.LimitFlags = self.KILL_ON_JOB_CLOSE
        if not k.SetInformationJobObject(self.handle, self.EXTENDED_LIMIT_INFORMATION, ctypes.byref(info), ctypes.sizeof(info)):
            raise OSError(ctypes.get_last_error(), "SetInformationJobObject failed")

    def add(self, pid: int) -> None:
        process = self.kernel32.OpenProcess(self.SET_QUOTA_AND_TERMINATE, False, pid)
        if not process:
            raise OSError(self.ctypes.get_last_error(), "OpenProcess failed")
        try:
            if not self.kernel32.AssignProcessToJobObject(self.handle, process):
                raise OSError(self.ctypes.get_last_error(), "AssignProcessToJobObject failed")
        finally:
            self.kernel32.CloseHandle(process)


class Worker:
    """The filter in a child process, spoken to in JSON lines over its stdin and stdout, one request at a time (the
    HTTP threads take turns through the lock)."""

    def __init__(self, filter_value: str, test_slow: bool = False):
        self.filter = filter_value
        self.test_slow = test_slow
        self.proc = None
        self.lines = None
        self.ready = False
        self.count = 0
        self.lock = threading.Lock()
        self.job = None
        self.job_failed = False

    def command(self) -> list[str]:
        # -I drops this folder from sys.path and ignores PYTHON* variables; the worker finds vendor/ itself. It gets
        # the filter hash the service started with and refuses to import a copy that has changed since.
        command = [sys.executable, "-X", "utf8", "-B", "-I", str(Path(__file__).resolve()), "--worker", "--filter", self.filter]
        return command + ["--test-slow"] if self.test_slow else command

    def start(self) -> None:
        self.lines = queue.Queue()
        self.ready = False
        # No console window and no stderr: the worker reports everything, its own failures included, on stdout. It
        # runs in this folder, so it never holds the caller's working folder. An idle worker ends on end of input;
        # on Windows the job object also ends one that is busy when this process is killed.
        self.proc = subprocess.Popen(
            self.command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(HERE),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if os.name == "nt" and not self.job_failed:
            try:
                self.job = self.job or _WindowsJob()
                self.job.add(self.proc.pid)
            except (OSError, AttributeError):
                self.job_failed = True
                log("could not tie the filter worker to this process; a worker stuck when the service is killed may outlive it")
        threading.Thread(target=self._read, args=(self.proc, self.lines), daemon=True).start()

    @staticmethod
    def _read(proc, lines) -> None:
        for raw in iter(proc.stdout.readline, b""):
            lines.put(raw)
        lines.put(None)

    def stop(self) -> None:
        if self.proc is None:
            return
        try:
            self.proc.stdin.close()  # the worker ends on end of input
            self.proc.wait(timeout=1)
        except (OSError, subprocess.TimeoutExpired):
            pass
        if self.proc.poll() is None:
            self.proc.kill()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        self.proc = None
        self.ready = False

    def restart(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.proc.kill()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        self.proc = None
        self.start()

    def wait_ready(self) -> None:
        deadline = time.monotonic() + READY_TIMEOUT
        while True:
            try:
                raw = self.lines.get(timeout=max(deadline - time.monotonic(), 0))
            except queue.Empty:
                raw = None
            answer = _json_line(raw)
            if answer is not None and answer.get("ready") is True:
                self.ready = True
                return
            why = str(answer.get("error", ""))[:300] if answer else "it did not start in time"
            self.stop()
            raise Refused(503, "worker_down", f"the filter worker could not start: {why}")

    def ask(self, message: dict) -> dict:
        with self.lock:
            return self._ask(message)

    def _ask(self, message: dict) -> dict:
        if self.proc is None or self.proc.poll() is not None:
            self.restart()
        if not self.ready:
            self.wait_ready()
        self.count += 1
        line = json.dumps({**message, "id": self.count}, ensure_ascii=True) + "\n"
        try:
            self.proc.stdin.write(line.encode("ascii"))
            self.proc.stdin.flush()
        except OSError:
            self.restart()
            raise Refused(503, "worker_down", "the filter worker had stopped; restarted") from None
        deadline = time.monotonic() + WORKER_TIMEOUT
        while True:
            try:
                raw = self.lines.get(timeout=max(deadline - time.monotonic(), 0))
            except queue.Empty:
                self.restart()
                raise Refused(503, "timeout", "the filter took longer than 2 s; worker killed and restarted") from None
            answer = _json_line(raw)
            if answer is None:
                self.restart()
                raise Refused(503, "worker_down", "the filter worker stopped; restarted")
            if answer.get("id") == self.count:
                return answer


def _json_line(raw):
    if raw is None:
        return None
    try:
        answer = json.loads(raw)
    except ValueError:
        return None
    return answer if isinstance(answer, dict) else None


class Filter:
    """Hide and restore with the vendored filter's public API only: Shield (hide, restore, held), found, leftover,
    lang.get and lang.sensitive.labels. Runs in the worker."""

    def __init__(self, get, shield, found, leftover):
        self.Shield, self.found, self.leftover = shield, found, leftover
        self.langs = {code: get(code) for code in ("cs", "en")}
        self.labels = {code: dict(lang.sensitive.labels) for code, lang in self.langs.items()}
        self.kinds = {}
        for code, labels in self.labels.items():
            by_label = {}
            for kind, label in labels.items():
                by_label.setdefault(label, []).append(kind)
            self.kinds[code] = by_label
        # The first two letters of every label word in both languages, for picking the few places in a reply draft
        # worth asking leftover() about (see _bare).
        self.heads = {_plain(form)[:2] for labels in self.labels.values() for label in labels.values()
                      for word in label.split() for form in (word, re.sub(r"\W", "", word))}

    def kinds_of(self, code: str, token: str) -> list[str]:
        return self.kinds[code].get(token[1:-1].rsplit(" ", 1)[0], [])

    def _comes_back(self, value: str, kinds: list[str]) -> bool:
        """Whether a held value may come back in the summary: every kind of its label is allowlisted, and the value
        itself holds nothing outside the allowlist (see NUMBER_IS_THE_DETAIL)."""
        if not kinds or not all(POLICY.get(kind, ("keep",))[0] == "restore" for kind in kinds):
            return False
        nfc = unicodedata.normalize("NFC", value)
        for lang in self.langs.values():
            if any(POLICY.get(kind, ("keep",))[0] != "restore" for kind, _ in self.found(nfc, lang)):
                return False
        if set(kinds) <= NUMBER_IS_THE_DETAIL:
            return phone_shape(nfc)
        if private_number(nfc):
            return False
        return "reference" not in kinds or order_shape(nfc)

    def _extras(self, code: str, nfc: str, known: list) -> list[tuple[str, str]]:
        """(kind, value) pairs the vendored filter misses (see HEALTH_EXTRA, NAME_ENDINGS and the rules after the blind
        set), passed to it as known details, so it hides them with its own stand-ins."""
        folded = _fold(nfc)

        def span(m) -> str:
            return nfc[slice(*m.span("value" if "value" in m.re.groupindex else 0))]

        extra = [("health", span(m)) for pattern in HEALTH_EXTRA[code] + HEALTH_ALL + HEALTH_SECOND
                 for m in re.finditer(pattern, folded)]
        extra += [("personal", span(m)) for pattern in PERSONAL_ALL for m in re.finditer(pattern, folded)]
        extra += [("income", span(m)) for pattern in INCOME_ALL for m in re.finditer(pattern, folded)]
        extra += [("birth_date", span(m)) for m in DE_BIRTH_DATE.finditer(folded)]
        extra += [("secret", span(m)) for m in OTP_VALUE.finditer(folded) if otp_code(m.group("value"))]
        extra += [("plate", m.group(0)) for m in SK_PLATE_CASED.finditer(nfc)
                  if PLATE_CUE.search(folded[max(m.start() - PLATE_REACH, 0):m.start()])]
        # A kind that comes back in the summary never takes over a detail of a kept kind the filter found itself.
        kept = [value for kind, value in known if POLICY.get(kind, ("keep",))[0] != "restore"]

        def add(kind: str, value: str) -> None:
            value = value.strip()
            if value and not any(value in other or other in value for other in kept):
                extra.append((kind, value))

        for m in LETTER_CODE.finditer(nfc):
            if letter_code(m.group(0)):
                add("reference", m.group(0))
        for m in CODE_CUE.finditer(folded):
            if code_after_cue(m.group("value")):
                add("reference", span(m))
        for m in SIGNATURE_NAME.finditer(folded):
            if signature_name(m.group("value")):
                add("name", span(m))
        # The last line may be a job title under the name ("S. Novak\nGeschäftsführerin"): the name is read above it.
        end = len(folded)
        title_line = re.search(r"\n[ \t]*([^\n]{2,60}?)[ \t\n]*$", folded)
        if title_line and job_title(title_line.group(1)):
            end = title_line.start()
        last = LAST_NAME.search(folded, 0, end)
        if last and signature_name(last.group("value")) and all(word[0].isupper() for word in span(last).split()):
            add("name", span(last))
        for m in CUE_NAME.finditer(folded):
            if (name := name_part(capitalised_run(span(m), last=False))) and signature_name(name):
                add("name", name)
        for m in NAME_BEFORE_CUE.finditer(folded):
            if len((name := name_part(capitalised_run(span(m), last=True))).split()) >= 2 and signature_name(name):
                add("name", name)
        for m in NAMED_AS.finditer(folded):
            if (name := name_part(capitalised_run(span(m), last=False))) and signature_name(name):
                add("name", name)
        for pattern in (NUMBER_SIGN_CODE, CODE_CUE_GAP):
            for m in pattern.finditer(folded):
                if code_after_cue(m.group("value")) or sum(sign.isdigit() for sign in m.group("value")) >= 4:
                    add("reference", span(m))
        for m in CAPS_CODE_CASED.finditer(nfc):
            before = folded[max(m.start() - 20, 0):m.start()]
            if not NOT_A_CODE.fullmatch(m.group(0)) and not NOT_CAPS_CODE.search(before):
                add("reference", m.group(0))
        for m in YEAR_CODE.finditer(nfc):
            add("reference", m.group(0))
        for m in EIRCODE_CASED.finditer(nfc):
            add("address", m.group(0))
        extra += [("personal", span(m)) for pattern in PERSONAL_THIRD for m in re.finditer(pattern, folded)]
        for m in SPELLED_EMAIL.finditer(folded):
            add("email", span(m))
        for m in PHONE_CUED.finditer(folded):
            if phone_digits(m.group("value")):
                add("phone", span(m))

        def name_above(start: int) -> None:
            """A line of two or three capitalised words right above an address line is the addressee's name."""
            line = nfc.rfind("\n", 0, start) + 1
            if line == 0 or nfc[line:start].strip():
                return
            above = nfc[nfc.rfind("\n", 0, line - 1) + 1:line - 1]
            if (NAME_LINE_CASED.fullmatch(above) and all(word[:1].isupper() for word in above.split())
                    and signature_name(above) and not job_title(above)):
                add("name", above)

        for m in DE_ADDRESS_CASED.finditer(nfc):
            add("address", m.group(0))
            name_above(m.start())
        for m in STREET_CASED.finditer(nfc):
            street = _plain(re.sub(r"^" + (re.escape(m.group("prep")) if m.group("prep") else ""), "", m.group(0)))
            if NOT_A_STREET.match(street) or not any(m.group(key) for key in ("prep", "slash", "line", "postcode")):
                continue
            add("address", m.group(0))
            name_above(m.start())
        for pattern in (US_CITY_ZIP_CASED, PO_BOX_CASED):
            for m in pattern.finditer(nfc):
                add("address", m.group(0))
        for kind, value in known:
            if kind == "address":
                for place in re.finditer(re.escape(value), nfc):
                    name_above(place.start())
        if code != "cs":
            return extra
        stems = {stem for kind, value in known if kind == "name" for word in WORD.findall(value) if word[0].isupper()
                 for stem in name_stems(word)}
        for word in {m.group(0) for m in WORD.finditer(nfc) if m.group(0)[0].isupper()}:
            plain = _plain(word)
            if any(plain.startswith(stem) and plain[len(stem):] in NAME_ENDINGS for stem in stems):
                extra.append(("name", word))
        return extra

    def _cue_kind(self, code: str, hidden: str, token: str) -> str | None:
        """The ID kind a phone stand-in really is, when the last cue before one of its places in the same sentence is
        an ID or birth-number cue; None when it is a phone cue or there is none."""
        cues = [("id_document", DOCUMENT_CUES[code]), ("birth_number", BIRTH_NUMBER_CUES[code]), ("phone", PHONE_CUES[code])]
        for place in re.finditer(re.escape(token), hidden):
            window = hidden[max(place.start() - CUE_REACH, 0):place.start()]
            window = window[max((m.end() for m in SENTENCE_BREAK.finditer(window)), default=0):]
            folded = _fold(window)
            last = max(((m.end(), kind) for kind, cue in cues if cue for m in cue.finditer(folded)), default=None)
            if last and last[1] != "phone":
                return last[1]
        return None

    @staticmethod
    def _after_otp_cue(hidden: str, token: str) -> bool:
        """Whether one of a stand-in's places comes right after a one-time code cue ("přišel kód [číslo C]")."""
        return any(OTP_BEFORE.search(_fold(hidden[max(place.start() - CUE_REACH, 0):place.start()]))
                   for place in re.finditer(re.escape(token), hidden))

    def _after_hide(self, code: str, hidden: str, held: dict) -> tuple[str, dict]:
        """IDs filed as phones get their own label, a phone held as a card gets the phone label, a one-time code held
        as a number gets the password label, and an address that ran past a British postcode is cut back to it, the
        rest going back into the text after its stand-in."""
        out = {}
        for token, value in held.items():
            kinds = self.kinds_of(code, token)
            new, rest = token, ""
            if "card" in kinds and re.match(r"\s*(?:\+|00)", value):
                kinds, new = ["phone"], f"[{self.labels[code]['phone']} {token[1:-1].rsplit(' ', 1)[1]}]"
            if kinds and set(kinds) <= {"reference", "phone"} and self._after_otp_cue(hidden, token):
                kinds, new = ["secret"], f"[{self.labels[code]['secret']} {token[1:-1].rsplit(' ', 1)[1]}]"
            if "phone" in kinds and (kind := self._cue_kind(code, hidden, token)):
                new = f"[{self.labels[code][kind]} {token[1:-1].rsplit(' ', 1)[1]}]"
            if "address" in kinds:
                postcode = list(UK_POSTCODE.finditer(value))
                tail = postcode and ADDRESS_TAIL.fullmatch(value, postcode[-1].end())
                if tail:
                    after = hidden.find(token) + len(token)
                    context = tail.group(0) + hidden[after:after + TAIL_CONTEXT].split("[", 1)[0]
                    if not any(self.found(context, lang) for lang in self.langs.values()):
                        value, rest = value[:postcode[-1].end()], tail.group(0)
            if new != token or rest:
                hidden = hidden.replace(token, new + rest)
            out[new] = value
        return hidden, out

    def hide(self, code: str, text: str) -> dict:
        lang = self.langs[code]
        nfc = unicodedata.normalize("NFC", text)
        # known=found(...) hides a repeat of a detail without its cue too (review point 14).
        known = list(self.found(nfc, lang))
        shield = self.Shield(lang, known=tuple(known + self._extras(code, nfc, known)))
        hidden, held = self._after_hide(code, shield.hide(text), dict(shield.held))
        if len(held) > MAX_HIDDEN:
            return {"error": "too_many_details"}
        # The restore takes held values of at most MAX_HELD_VALUE characters; a hide that holds a longer one would
        # send Claude a lead whose restore always fails, so it fails closed here, before Claude.
        if any(len(value) > MAX_HELD_VALUE for value in held.values()):
            return {"error": "too_large"}
        kinds = sorted({kind for token in held for kind in self.kinds_of(code, token)})
        return {"ok": {"text": hidden, "held": held, "kinds": kinds}}

    def _both(self, code: str, other: str, own: dict, twins: dict, text: str) -> str:
        """A restore in the hide's language, then in the other one, so that a stand-in Claude wrote back in the
        other language's label ([jméno A] for a held [name A]) is read too (review point 8)."""
        if own:
            text = self.Shield(self.langs[code], held=dict(own)).restore(text)
        if twins:
            text = self.Shield(self.langs[other], held=dict(twins)).restore(text)
        return text

    def _leftover(self, text: str, code: str, other: str) -> bool:
        return self.leftover(text, self.langs[code]) or self.leftover(text, self.langs[other])

    def _bare(self, draft: str, code: str, other: str, marker: str) -> str:
        """Stand-ins written without brackets that leftover() flags on their own, either language ("jméno Z", "phone
        Q", "data narození C"), become the marker too (decision 6: with or without brackets, where the filter can
        tell). Each candidate is one to three words and the letters; the shortest ending that leftover() flags, read
        with one sign before it and two after (so "(jméno A)" and "A&E" stay as the filter reads them), is replaced,
        so "zavoláme na telefon C" keeps "zavoláme na". Only words that start like a label are asked about."""
        parts, place = [], 0
        for letters in BARE_LETTERS.finditer(draft):
            begin = max(place, draft.rfind("\n", 0, letters.start()) + 1, letters.start() - 120)
            words = list(re.finditer(r"\S+", draft[begin:letters.start()]))[-3:]
            for word in reversed(words):
                start, end = begin + word.start(), letters.end()
                if _plain(re.sub(r"^\W+", "", word.group(0)))[:2] not in self.heads:
                    continue
                if self._leftover(draft[max(start - 1, 0):end + 2], code, other):
                    parts += [draft[place:start], marker]
                    place = end
                    break
        return "".join(parts) + draft[place:]

    def restore(self, code: str, held: dict, values: dict) -> dict:
        other = "en" if code == "cs" else "cs"
        entries = []
        for token, value in held.items():
            kinds = self.kinds_of(code, token)
            if not kinds:
                return {"error": "bad_field"}  # a label the hide's language does not give
            letters = token[1:-1].rsplit(" ", 1)[1]
            twins = sorted({f"[{self.labels[other][kind]} {letters}]" for kind in kinds if kind in self.labels[other]})
            back = "summary" in values and self._comes_back(value, kinds)
            entries.append((token, value, kinds, twins, back))
        out, left, kept, removed = {}, {}, set(), 0
        if "summary" in values:
            # A kept stand-in is "restored" to itself, so a loose or other-language form of it becomes the exact one.
            own = {token: (value if back else token) for token, value, _, _, back in entries}
            twins = {twin: own[token] for token, _, _, names, _ in entries for twin in names}
            summary = self._both(code, other, own, twins, values["summary"])
            masked = summary
            for token, _, kinds, _, back in entries:
                if not back and token in summary:
                    kept.update(kinds)
                    masked = masked.replace(token, " ")
            out["summary"] = summary
            left["summary"] = self._leftover(masked, code, other)
        if "reply_draft" in values:
            marker = DRAFT_MARKER[code]
            draft = values["reply_draft"]
            own = {token: marker for token, *_ in entries}
            twins = {twin: marker for _, _, _, names, _ in entries for twin in names}
            marked = self._both(code, other, own, twins, draft)
            marked = BRACKETED.sub(lambda m: marker if self._leftover(m.group(0), code, other) else m.group(0), marked)
            if self._leftover(marked, code, other):
                marked = self._bare(marked, code, other, marker)
            removed = max(marked.count(marker) - draft.count(marker), 0)
            out["reply_draft"] = marked
            left["reply_draft"] = self._leftover(marked, code, other)
        return {"ok": {"values": out, "leftover": left, "kept": sorted(kept), "draft_removed": removed}}

    def handle(self, message: dict) -> dict:
        if message.get("op") == "hide":
            return self.hide(message["lang"], message["text"])
        if message.get("op") == "restore":
            return self.restore(message["lang"], message["held"], message["values"])
        return {"error": "worker_down", "why": "unknown operation"}

    def warm(self) -> None:
        for code, text in WARM_UP.items():
            hidden = self.hide(code, text)["ok"]
            self.restore(code, hidden["held"], {"summary": hidden["text"], "reply_draft": hidden["text"]})


def _test_triggers(message: dict) -> None:
    """Only in a worker started with --test-slow: a really slow pattern, or the worker dying, on request."""
    if message.get("op") != "hide":
        return
    if message.get("text") == TEST_SLOW_TEXT:
        re.match(r"(a+)+$", "a" * 64 + "!")  # exponential backtracking: it does not end in any useful time
    if message.get("text") == TEST_EXIT_TEXT:
        os._exit(3)


class _SourceOnly(importlib.machinery.SourceFileLoader):
    """Compiles the vendored source on every import and never reads bytecode, so no .pyc can stand in for it."""

    def get_code(self, fullname):
        path = self.get_filename(fullname)
        return self.source_to_code(self.get_data(path), path)


class _Vendored:
    """Finds the vendored assistant package, as source only, and nothing else. vendor/ itself stays off sys.path, so
    nothing in it can stand in for a standard-library module (a planted tomllib.pyc, say)."""

    def __init__(self, vendor: Path):
        self.vendor = str(vendor)

    def find_spec(self, name, path=None, target=None):
        if name != "assistant" and not name.startswith("assistant."):
            return None
        for folder in path or [self.vendor]:
            spec = importlib.machinery.FileFinder(folder, (_SourceOnly, [".py"])).find_spec(name, target)
            if spec is not None:
                return spec
        return None


def import_filter(vendor: Path):
    """(get, Shield, found, leftover) of the vendored filter, imported from its source only."""
    sys.meta_path.insert(0, _Vendored(vendor))
    from assistant.lang import get
    from assistant.sensitive import Shield, found, leftover

    return get, Shield, found, leftover


def worker_main(test_slow: bool, expected: str | None) -> int:
    out = sys.stdout.buffer
    sys.stdout = sys.stderr  # only the protocol goes to the main process

    def send(answer: dict) -> None:
        out.write((json.dumps(answer, ensure_ascii=True) + "\n").encode("ascii"))
        out.flush()

    if hasattr(signal, "SIGINT"):
        signal.signal(signal.SIGINT, signal.SIG_IGN)  # the main process stops the worker, a Ctrl+C does not
    try:
        # The service checked vendor/ against SOURCE.json when it started. A worker it starts later (after a timeout
        # or a crash) checks again, right before importing, that the files are still the ones every answer names.
        if filter_hash(vendor_hashes(HERE / "vendor")) != expected:
            send({"ready": False, "error": "the vendored filter changed since the service started; restart the service"})
            return 1
        engine = Filter(*import_filter(HERE / "vendor"))
        engine.warm()
    except Exception as err:  # noqa: BLE001 - reported to the main process, which refuses to serve
        send({"ready": False, "error": f"{type(err).__name__}: {err}"})
        return 1
    send({"ready": True})
    for raw in iter(sys.stdin.buffer.readline, b""):
        ident = None
        try:
            message = json.loads(raw)
            ident = message["id"]
            if test_slow:
                _test_triggers(message)
            answer = engine.handle(message)
        except Exception as err:  # noqa: BLE001 - the class name only: an exception's text can quote the input
            answer = {"error": "worker_down", "why": type(err).__name__}
        send({"id": ident, **answer})
    return 0


# --- the HTTP side --------------------------------------------------------------------------------------------------

WORKER_ERRORS = {"too_many_details": 422, "too_large": 413, "bad_field": 400, "worker_down": 503}


class _Deadline(io.RawIOBase):
    """The connection as a raw stream whose reads all end by one deadline: each read waits at most the time left, so
    a client sending a byte now and then cannot keep a request open (the per-read timeout alone would let it)."""

    def __init__(self, sock, deadline: float):
        self.sock, self.deadline = sock, deadline

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("the request took too long to arrive")
        self.sock.settimeout(left)
        return self.sock.recv_into(buffer)


class Server(ThreadingHTTPServer):
    # One thread per connection: a client that sends slowly holds only its own thread, and the worker still answers
    # one request at a time (Worker.lock). The threads never keep the service from stopping.
    daemon_threads = True
    block_on_close = False
    # On Windows SO_REUSEADDR lets a second process take a port that is in use; ask for the port alone instead.
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, worker: Worker, filter_hash_value: str):
        self.worker = worker
        self.filter = filter_hash_value
        super().__init__(address, Handler)

    def server_bind(self) -> None:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        # TCPServer's bind without HTTPServer's getfqdn(), which can wait on a reverse DNS lookup.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def handle_error(self, request, client_address) -> None:
        log(f"error while answering a request ({sys.exc_info()[0].__name__})")


class Handler(BaseHTTPRequestHandler):
    server_version = "shield"
    sys_version = ""
    protocol_version = "HTTP/1.0"  # one request per connection
    timeout = 5  # seconds for each read and write; REQUEST_DEADLINE bounds the whole request

    def setup(self) -> None:
        super().setup()
        self.rfile.close()  # the buffered file setup() made; the socket stays open
        self.rfile = io.BufferedReader(_Deadline(self.connection, time.monotonic() + REQUEST_DEADLINE))

    def log_message(self, *args) -> None:  # no request line, path or query in any log
        pass

    def log_error(self, *args) -> None:  # http.server's own lines can quote the request
        log("a connection failed or timed out")

    def send_error(self, code, message=None, explain=None) -> None:
        # http.server's own refusals (a broken request line, an unknown method, a header block too long) would echo
        # part of the request in their page; they get a fixed code instead.
        if code in (405, 501):
            status, error = (405, "method") if getattr(self, "path", None) in ROUTES else (404, "not_found")
        elif code in (413, 414, 431):
            status, error = 413, "too_large"
        elif code == 404:
            status, error = 404, "not_found"
        else:
            status, error = 400, "bad_json"
        self.refuse(Refused(status, error))

    def do_GET(self) -> None:
        self.serve()

    do_POST = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do_GET

    def answer(self, status: int, body: dict) -> None:
        # Plain ASCII on the wire, every other sign as a \u escape. n8n's HTTP Request node guesses the charset of an
        # answer that holds three signs from U+0080 to U+00FF in a row ("120 × 80", "ááá") whatever the header says,
        # and may read UTF-8 as GB18030: the hidden text would reach Claude garbled and the restore fail. JSON
        # parsers read the escapes back to the same text.
        data = json.dumps(body, ensure_ascii=True, separators=(",", ":")).encode("ascii")
        self.connection.settimeout(self.timeout)  # the last read may have left only a moment of the deadline
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 405:
            self.send_header("Allow", ROUTES[self.path])
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def refuse(self, refused: Refused) -> None:
        where = f" on {self.path}" if getattr(self, "path", None) in ROUTES else ""
        log(f"{refused.status} {refused.code}{where}" + (f": {refused.why}" if refused.why else ""))
        self.close_connection = True
        try:
            self.answer(refused.status, {"v": API, "error": refused.code})
        except OSError:
            pass

    def read_body(self) -> bytes:
        lengths = self.headers.get_all("Content-Length") or []
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,18}", lengths[0].strip()):
            raise Refused(411, "length_required")
        length = int(lengths[0])
        if length > MAX_BODY:
            raise Refused(413, "too_large")
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise Refused(400, "bad_json")
        media = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if media != "application/json":
            raise Refused(415, "json_only")
        return raw

    def serve(self) -> None:
        try:
            method = ROUTES.get(self.path)
            if method is None:
                raise Refused(404, "not_found")
            if self.command != method:
                raise Refused(405, "method")
            if self.path == "/v1/health":
                self.answer(200, {"v": API, "filter": self.server.filter})
                return
            data = parse_body(self.read_body())
            message = hide_request(data) if self.path == "/v1/hide" else restore_request(data)
            answer = self.server.worker.ask(message)
            if "error" in answer:
                code = str(answer["error"])
                why = re.sub(r"[^A-Za-z_ ]", "", str(answer.get("why", "")))[:60]
                raise Refused(WORKER_ERRORS.get(code, 503), code if code in WORKER_ERRORS else "worker_down",
                              f"the filter raised {why}" if why else "")
            ok = answer["ok"]
            if message["op"] == "hide":
                body = {"v": API, "lang": message["lang"], "text": ok["text"], "held": ok["held"], "kinds": ok["kinds"]}
            else:
                body = {"v": API, "values": ok["values"], "leftover": ok["leftover"], "kept": ok["kept"],
                        "draft_removed": ok["draft_removed"]}
            self.answer(200, {**body, "filter": self.server.filter})
        except Refused as refused:
            self.refuse(refused)
        except TimeoutError:
            log("a connection failed or timed out")
        except OSError:
            log("a client went away before the answer")


def _stop(_signum, _frame):
    raise SystemExit(0)


def main(argv=None) -> int:
    if sys.version_info < (3, 11):
        log("needs Python 3.11 or newer (possessive quantifiers and tomllib)")
        return 2
    parser = argparse.ArgumentParser(description="The personal-data filter service (DESIGN-SHIELD.md 4.2).")
    parser.add_argument("--host", default=LOOPBACK, help=f"address to listen on; only {LOOPBACK} without --container")
    parser.add_argument("--port", type=int, default=PORT, help=f"port (default {PORT}; 0 picks a free one)")
    parser.add_argument("--container", action="store_true", help="inside a container: listen on every interface")
    parser.add_argument("--test-slow-worker", action="store_true", help="tests only: the worker honours slow and exit triggers")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--filter", help=argparse.SUPPRESS)
    parser.add_argument("--test-slow", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.worker:
        return worker_main(args.test_slow, args.filter)
    try:
        host = bind_host(args.host, args.container, os.environ, os.path.exists("/.dockerenv"))
    except ValueError as err:
        log(str(err))
        return 2
    filter_value, problem = check_vendor()
    if problem:
        log(problem)
        return 3
    worker = Worker(filter_value, test_slow=args.test_slow_worker)
    try:
        server = Server((host, args.port), worker, filter_value)
    except OSError as err:
        log(f"cannot listen on {host}:{args.port} ({err.strerror or type(err).__name__})")
        return 4
    try:
        worker.start()
        worker.wait_ready()
        warm = worker.ask({"op": "hide", "lang": "cs", "text": WARM_UP["cs"]})
        if not warm.get("ok", {}).get("held"):
            raise Refused(503, "worker_down", "the warm-up hide found no detail")
    except Refused as refused:
        log(f"{refused.why or refused.code}; not serving")
        worker.stop()
        server.server_close()
        return 5
    for name in ("SIGTERM", "SIGBREAK"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), _stop)
    log(f"listening on http://{host}:{server.server_port}, filter {filter_value}")
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        worker.stop()
        server.server_close()
        log("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
