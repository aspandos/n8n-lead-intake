"""Personal details stay on this server. Whatever a customer writes passes through here before any of
it may leave for Claude or for a voice service. Nothing here calls anything: it is rules and word lists.

`scan` finds the details. `Shield` is one call to an outside service: it swaps each detail for a stand-in
such as [e-mail A] and puts the real value back into what comes home, so the code works with real values
and the service never sees them. Rules cannot catch everything, above all a name with nothing around it
that marks it as a name. eval/sensitive_check.py measures what still gets through.

Where the rules doubt, they hide: a stand-in costs an answer a little, a leak cannot be taken back.
The word lists hold composed letters, so text is read in NFC: Shield.hide puts it in that form itself,
and callers of scan, kinds, details and found pass NFC text.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from functools import cache
from itertools import islice

from .czech import strip_diacritics
from .lang import Language, available, get as language

MONEY_AFTER = re.compile(r"\s*(?:kč|kc|czk|korun\w*|eur\w*|€|usd|\$|£|,-|tis\b)", re.I)
MONEY_BEFORE = re.compile(r"(?:kč|czk|eur|usd|€|\$|£)\s*$", re.I)
# Digit groups are also split by a no-break space (Word, Outlook, PDFs, Option+Space on a Mac), a
# narrow, thin or figure space, or a tab. scan() reads each as a plain space, one sign for one sign.
SPACES = str.maketrans(dict.fromkeys("\t\N{NO-BREAK SPACE}\N{FIGURE SPACE}\N{THIN SPACE}\N{NARROW NO-BREAK SPACE}", " "))
# Disk sizes and ordinals glued to a digit, which make it no plate ("1TB 7200"). A real Czech plate
# such as 1TB 2345 then needs its SPZ cue. Units such as KS or CM stay plates in capitals, where they
# are rare. In lower case, as phones type, counts, weights and ordinals are common: "2ks 1500 Kč",
# "5kg 1000", "March 1st 2026".
UNITS = r"(?:TB|GB|MB|KB|ND|RD|TH)\b"
UNITS_TYPED = r"(?:tb|gb|mb|kb|nd|rd|th|st|ks|kg|km|kw|cm|mm|ml)\b"
# Three letters after a lower-case "ab12" that make it a product and no British plate: "nb15 pro".
PRODUCT_WORDS = r"(?:pro|max|usb|air|lte|gps|kit|set|box|led|lcd|rgb|ssd|hdd|ram|mic|cam|fan|duo|neo|one|mix|fit|hdr)\b"

# The same in every language. A later row never replaces an earlier one, they only join up.
# Separators that can repeat are possessive (*+, ++): a long run of spaces must not be tried every way.
EVERYWHERE = (
    ("email", re.compile(r"(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+")),
    # A slash with spaces round it too: "850101 / 1234".
    ("birth_number", re.compile(r"(?<![\w+/-])\d{6}(?: ?/ ?)?\d{3,4}(?![\d/-])")),
    ("account", re.compile(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b")),  # IBAN.
    # An IBAN in any case, written together or not: digit groups after an optional bank code in letters.
    ("account", re.compile(r"\b[a-z]{2}\d{2}(?: ?[a-z]{4})?(?: ?\d{4}){2,7}(?: ?\d{1,4})?\b", re.I)),
    ("account", re.compile(r"(?<![\w+/-])(?:\d{1,6}-)?\d{2,10}/\d{4}(?![\d/])")),
    # With spaces round the slash only for a long number, so "12 / 2024" stays a month: "1234567890 / 0100".
    ("account", re.compile(r"(?<![\w+/-])(?:\d{1,6}-)?\d{6,10} ?/ ?\d{4}(?![\d/])")),
    ("card", re.compile(r"(?<![\w+/-])\d(?:[ -]?\d){12,18}(?![\d/-])")),
    ("phone", re.compile(r"(?<![\w/-])(?:\+|00)\d{1,3}[ .-]?\(?\d{1,4}\)?(?:[ .-]?\d{2,4}){1,4}(?![\d/-])")),
    # A dot or a comma before a number stops it only after a digit, so "Tel.777 123 456" is a phone.
    ("phone", re.compile(r"(?<![\w/-])(?<!\d[.,])[1-9]\d{2}[ .-]?\d{3}[ .-]?\d{3}(?![\d/-])")),
    ("phone", re.compile(r"(?<![\w/-])(?<!\d[.,])0\d{2,4}[ .-]\d{3,4}[ .-]?\d{3,4}(?![\d/-])")),
    ("phone", re.compile(r"\(\d{3}\) ?\d{3}[ -]?\d{4}(?!\d)")),
    ("birth_date", re.compile(r"(?<!\d)\d{1,2}[./-] ?\d{1,2}[./-] ?(?:19\d\d|200\d)(?!\d)")),
    ("birth_date", re.compile(r"(?<!\d)(?:19\d\d|200\d)-\d{2}-\d{2}(?!\d)")),
    # These two count only with a month name in the middle (see scan): "2 auta 2008" is no date.
    ("birth_date", re.compile(r"(?<!\d)\d{1,2}\.?(?:st|nd|rd|th)?\s++(?P<month>[^\W\d_]{3,})\s++(?:19\d\d|200\d)(?!\d)")),
    ("birth_date", re.compile(r"\b(?P<month>[^\W\d_]{3,})\s++\d{1,2},?\s++(?:19\d\d|200\d)(?!\d)")),
    # A full stop after a number ends the sentence, a dot and a digit go on with it: "IP 10.0.0.12.".
    ("location", re.compile(r"(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)")),  # IP address.
    # Coordinates with four decimals or more, or three with a degree sign or a side of the world: Czech
    # prices with dotted thousands (12.500, 13.900) have three and neither.
    ("location", re.compile(r"(?<![\d.])-?\d{1,2}\.\d{4,}°?(?: ?[NS]\b)?\s*+[,;]?\s*+-?\d{1,3}\.\d{4,}°?(?: ?[EWV]\b)?")),
    ("location", re.compile(
        r"(?<![\d.])-?\d{1,2}\.\d{3,}(?:°(?: ?[NS]\b)?| ?[NS]\b)\s*+[,;]?\s*+-?\d{1,3}\.\d{3,}(?:°(?: ?[EWV]\b)?| ?[EWV]\b)"
    )),
    # Or three with a minus sign before one of them ("51.507, -0.127"): a price is never below zero. A
    # minus after the first takes a comma before it, as "12.500 -13.900" is a range of prices, unless
    # a zero follows it: no price with dotted thousands starts "0." ("51.507 -0.127").
    ("location", re.compile(
        r"(?<![\d.])(?:-\d{1,2}\.\d{3,}(?:\s*+[,;]\s*+|\s++)-?\d{1,3}\.\d{3,}|\d{1,2}\.\d{3,}(?:\s*+[,;]\s*+-\d{1,3}|\s++-0)\.\d{3,})(?!\d|\.\d)"
    )),
    # Degrees, minutes and seconds, or decimals after a comma, each with its side of the world.
    ("location", re.compile(
        r"(?<!\d)\d{1,2}° ?\d{1,2}['′’] ?(?:\d{1,2}(?:[.,]\d{1,3})? ?(?:\"|″|”|'')? ?)?[NSns]\b[,;]? ?"
        r"\d{1,3}° ?\d{1,2}['′’] ?(?:\d{1,2}(?:[.,]\d{1,3})? ?(?:\"|″|”|'')? ?)?[EWVewv]\b"
    )),
    ("location", re.compile(r"(?<![\d,])\d{1,2},\d{3,} ?[NSns]\b[,;]? ?\d{1,3},\d{3,} ?[EWVewv]\b")),
    ("address", re.compile(r"(?<![\d-])\d{3} \d{2}(?![\d])(?:\s++[^\W\d_]+)?")),  # Czech postcode.
    # With a town of two words, or one with "nad", "pod", "na" or "u": "250 01 Ústí nad Labem".
    ("address", re.compile(
        r"(?<![\d-])\d{3} \d{2}(?![\d])\s++[^\W\d_]+(?:-[^\W\d_]+)?(?:\s++(?=[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ])[^\W\d_]+)?"
        r"\s++(?:nad|pod|na|u)\s++(?=[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ])[^\W\d_]+"
    )),
    # British postcode, in any case. Its last two letters are never C, I, K, M, O or V. Memory sizes
    # (M2 8GB, A15 4GB, 2TB) are left alone, and so are ordinals typed in lower case (i5 8th), while
    # B1 1ST and EH1 1TH in capitals are postcodes.
    ("address", re.compile(
        r"\b[A-Z]{1,2}\d[A-Z\d]? ?(?:[1248](?!(?:GB|TB)\b)|[035679])(?!(?-i:th|st|nd|rd)\b)[ABD-HJLNP-UW-Z]{2}\b", re.I
    )),
    # Plates in capitals and in lower case, since phones type that. "1TB 7200" is a disk, "2ks 1500" a
    # count, and a British plate is never followed by a hyphen: "PR10 USB-C" is a cable.
    ("plate", re.compile(rf"\b\d(?!{UNITS})[A-Z][A-Z0-9][ -]?\d{{4}}\b")),
    ("plate", re.compile(rf"\b\d(?!{UNITS_TYPED})[a-z][a-z0-9][ -]?\d{{4}}\b")),
    ("plate", re.compile(r"\b[A-Z]{2}\d{2} ?[A-Z]{3}\b(?!-)")),
    ("plate", re.compile(rf"\b[a-z]{{2}}\d{{2}} ?(?!{PRODUCT_WORDS})[a-z]{{3}}\b(?!-)")),
    ("plate", re.compile(r"\b[A-Z]{2} \d{2} [A-Z]{3}\b")),
    ("plate", re.compile(r"\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-hj-npr-z0-9]{17}\b", re.I)),  # VIN.
    ("id_document", re.compile(r"\b[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b")),  # UK National Insurance.
    ("reference", re.compile(r"\b[A-Za-z]{1,5}-\d{2,4}-\d{3,8}\b")),
    ("reference", re.compile(r"\b[A-Z]{1,5} \d{2,4} \d{3,8}\b")),
    ("reference", re.compile(r"\b[A-Za-z]{1,5}-\d{5,}\b")),
    # Any long number that is not money or a date, however it is split.
    ("reference", re.compile(r"(?<![\w/-])(?<!\d[.,])\d{6,}(?![\w/-])")),
    ("reference", re.compile(r"(?<![\w/-])(?<!\d[.,])\d(?:[ .-]?\d){6,}(?![\w/-])")),
)
DATE = re.compile(r"\d{1,2}[./-]\s?\d{1,2}[./-]\s?\d{2,4}|\d{4}-\d{2}-\d{2}")
# A date with the time after it ("3.11.2026 14.30") is no number to hide either.
DATE_TIME = re.compile(rf"(?:{DATE.pattern})(?:,? ?\d{{1,2}}(?:[.:]\d{{2}})?)?")
WORD = re.compile(r"[^\W\d_]+(?:['’-][^\W\d_]+)*")
MODEL = re.compile(r"\s?\"?\d")
# Where a clause ends right after a word: "I am Sydney.", "Jsem Braun, volám…".
CLAUSE_END = re.compile(r"[ \t]*+(?:[.,;:!?)\n]|$)")
# Surnames that also name a colour. After a brand or a product line they are its colour ("Galaxy White",
# "iPhone Green"), after a city or a word that is no brand they are a surname: "Sydney Green", "Kingston
# White". Brands that are surnames too (Kingston, Marshall) are left out of BRANDS.
COLOURS = frozenset({"white", "green", "gray", "grey", "black", "brown"})
BRANDS = frozenset(
    "apple asus acer bose bosch canon dell galaxy garmin google huawei kindle lenovo microsoft nikon nintendo "
    "paperwhite philips playstation pixel samsung siemens sony xbox xiaomi ipad iphone macbook watch band buds "
    "logitech razer steelseries hyperx corsair jbl sennheiser jabra beats airpods nvidia geforce radeon msi "
    "gigabyte oneplus oppo realme motorola nokia redmi poco panasonic toshiba hisense tcl dyson tefal rowenta "
    "delonghi krups sencor electrolux whirlpool beko gorenje miele roborock ecovacs irobot roomba gopro dji "
    "fujifilm olympus leica epson kyocera seagate sandisk synology netgear fitbit suunto amazfit withings oculus "
    "wacom kobo pocketbook sonos denon yamaha elgato thinkpad ideapad zenbook vivobook inspiron pavilion surface "
    "chromebook".split()
)
# Brands that are surnames too: after a first name they are its surname, "Milan Braun", and before one
# they are a surname written first, "Braun Petr".
PRONOUN_I = re.compile(r"I(?:['’][a-z]|\s++[a-z])")
# Little words inside a surname, which the name goes on past to the word with a capital after them:
# "Niamh Ó Ceallacháin", "Jan van der Berg", "Ana de la Cruz".
PARTICLES = r"(?:Ó|O|Ní|Nic|Mac|Mc|Uí|Ua|van|von|der|den|de|da|di|du|dos|del|della|la|le|ten|ter|bin|ibn|al|el)"
PARTICLE_THEN = re.compile(rf"(?:[ \t]++{PARTICLES}\b){{1,3}}[ \t]++(?P<last>[^\W\d_]+(?:['’-][^\W\d_]+)*)")
ENDS_PARTICLE = re.compile(rf"(?<![^\W\d_]){PARTICLES}$")
WORD_AFTER = re.compile(r"[ \t]++(?P<last>[^\W\d_]+(?:['’-][^\W\d_]+)*)")
ARTICLES = frozenset("the a an this that these those our your their its".split())
SURNAME_BRANDS = frozenset({"braun", "marshall", "kingston", "honor", "pioneer", "dyson", "philips", "siemens", "bosch", "miele"})
# When finds overlap, the stand-in names the most private of them: code that asks whether a health
# detail was hidden must not hear no because an address cue swallowed it. Kinds not listed tie.
RANK = {"health": 0, "personal": 1}
# Kinds whose numbers take any shape, so that only their cue can name them (see _finds).
NAMED_BY_CUE = frozenset({"id_document", "birth_number"})


@dataclass(frozen=True)
class Found:
    kind: str
    start: int
    end: int


class _Folded(dict):
    """The folded form of each sign, worked out the first time the sign is met. It keeps a few thousand,
    so that text made of every sign there is cannot fill the server's memory."""

    def __missing__(self, code: int) -> str:
        folded = (strip_diacritics(chr(code).lower()) or " ")[:1]
        if len(self) < 4096:
            self[code] = folded
        return folded


_FOLDED = _Folded()


def fold(text: str) -> str:
    """Lowercase and no diacritics, one sign for one sign, so that positions fit the original text."""
    return text.translate(_FOLDED).replace("’", "'")


@cache
def _months() -> frozenset[str]:
    """Month names of every language, folded, for the dates written with one."""
    return frozenset(fold(name) for lang in _languages() for name in lang.months)


def _money(text: str, start: int, end: int) -> bool:
    return bool(MONEY_AFTER.match(text, end) or MONEY_BEFORE.search(text[max(start - 5, 0):start]))


# How card numbers are written: in one run, in fours, or in the 4-6-5 of an American Express card.
CARD_SHAPE = re.compile(r"\d{13,19}|\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,4})?|\d{4}[ -]\d{6}[ -]\d{4,5}")


def _a_card(value: str) -> bool:
    """Whether a number is written as a card number and passes the card check sum (Luhn), so a sum
    next to it does not make it money: "You charged 5555 5555 5555 4444 £49.99 twice". A price such as
    "1 250 000-1 390 000 Kč" has neither the shape nor, mostly, the sum."""
    if not CARD_SHAPE.fullmatch(value):
        return False
    total = 0
    for place, sign in enumerate(reversed(re.sub(r"\D", "", value))):
        digit = int(sign) * (2 if place % 2 else 1)
        total += digit - 9 if digit > 9 else digit
    return total % 10 == 0


def _capitals(value: str) -> bool:
    """Whether a value has letters and all of them are capitals."""
    return any(sign.isalpha() for sign in value) and not any(sign.islower() for sign in value)


def _opens(gap: str) -> bool:
    """Whether the signs between two words end a sentence: a stop or a colon, or a new line."""
    tail = gap.rstrip()
    return "\n" in gap[len(tail):] or tail.endswith((".", "!", "?", ":"))


@cache
def _languages() -> tuple[Language, ...]:
    return tuple(language(code) for code in available())


def _is_surname_form(word: str) -> bool:
    return len(word) >= 6 and bool(re.search(r"ov(?:á|é|ou)$", word))


def _a_surname_anywhere(word: str) -> bool:
    plain = fold(word)
    return _is_surname_form(word) or any(lang.stem(plain) in lang.sensitive.surnames for lang in _languages())


def _a_first_name_anywhere(word: str) -> bool:
    """Whether a word is a first name in any language here: the English assistant serves a Czech business
    too, so Milan is a name to it as well as a city. A brand or a place is a first name only as it is
    written, not by its stem: Sony and Philips are no Soňa, Philip."""
    plain = fold(word)
    return any(
        plain in lang.sensitive.first_plain
        or (plain not in lang.sensitive.public and lang.stem(plain) in lang.sensitive.first_names)
        for lang in _languages()
    )


def _a_name_anywhere(word: str) -> bool:
    """Whether a word is a first name or a surname in any language here."""
    return _a_surname_anywhere(word) or _a_first_name_anywhere(word)


def _ends_here(text: str, position: int, words) -> bool:
    """Whether the clause ends at a position, goes on with a little word ("Jsem Braun a volám…") or
    with a verb that follows a name: "I am Sydney calling", "Jsem Braun nabořil jsem…"."""
    if CLAUSE_END.match(text, position):
        return True
    if text[position:position + 1] != " ":
        return False
    after = WORD.match(text, position + 1)
    if after and fold(after.group(0)) in words.name_stop:
        return True
    return bool(words.name_then and words.name_then.match(fold(text[position + 1:position + 41])))


def _after_cue(text: str, position: int, words, any_case: bool, person: bool = False, own: bool = False,
               typed: bool = False) -> Found | None:
    """The words of a name right after a cue: up to three, on the same line, with no comma between.
    After a weak cue a word needs a capital and is no brand or place ("koupila jsem Tefal fritézu"),
    unless it is a name somewhere too or a name follows it: "This is Milan Novák", "I am Sydney Smith".
    After a cue by which customers name themselves (`own`: "I am", "jsem", "Hi, this is", "volám za") a
    brand or a place is a name too when the clause ends with it or goes on with a verb ("I am Sydney.",
    "Jsem Braun.", "I am Sydney calling"), or when another unknown word with a capital follows and the
    clause ends after that one: "I'm Paris Hilton.", while "Jsem Tefal fanoušek", "I'm Dell XPS user" and
    "I am Lenovo Legion owner" keep their brands. After a title, a relative, a sign-off or a cue by which
    customers act for someone (`person`: "Mr Marshall", "pojistník Braun", "on behalf of Kingston") a
    word with a capital is a name. After a title or such a cue (`typed`) so is a name typed without its
    capital: "mrs novak", "pojistník novák". A brand keeps its 's after the other weak cues ("It's
    Samsung's fault"), while "I am Sydney's mum" names a person."""
    end = None
    ahead = list(islice(WORD.finditer(text, position), 4))
    for count, word in enumerate(ahead):
        gap = text[end if end is not None else position:word.start()]
        plain = fold(word.group(0)) if own else fold(word.group(0)).split("'")[0]
        if count == 3 or gap.strip() or plain in words.name_stop:
            break
        if not any_case and not word.group(0)[0].isupper() and not (typed and _a_name_anywhere(word.group(0))):
            break
        if not any_case and not person and plain in words.public and not _a_name_anywhere(word.group(0)):
            then = ahead[count + 1] if count + 1 < len(ahead) else None
            glued = bool(then) and text[word.end():then.start()] == " " and then.group(0)[0].isupper()
            later = fold(then.group(0)) if then else ""
            unknown = (
                glued and not then.group(0).isupper() and (later not in words.public or later in SURNAME_BRANDS)
                and later not in words.name_stop and not MODEL.match(text, then.end()) and _ends_here(text, then.end(), words)
            )
            if not ((glued and _a_name_anywhere(then.group(0))) or (own and (_ends_here(text, word.end(), words) or unknown))):
                break
        end = word.end()
    return Found("name", position, end) if end else None


def _typed_name(typed: str, plain: str, words) -> bool:
    """Whether a word typed without capitals is a first name: as the name is written, or with some of its
    diacritics left out ("lukaš" for Lukáš), but never with one the name lacks: "daná" is no Dana."""
    return any(
        len(form) == len(typed) and all(sign in (want, bare) for sign, want, bare in zip(typed, form, plain))
        for form in words.first_lower.get(plain, ())
    )


def _names(text: str, folded: str, lang: Language) -> list[Found]:
    words = lang.sensitive
    found = []
    cues = ((words.strong_name, True, False), (words.weak_name, False, False), (words.person_name, False, True))
    for pattern, any_case, person in cues:
        for cue in pattern.finditer(folded):
            own, acts, title = (group in pattern.groupindex and cue.group(group) is not None for group in ("own", "acts", "title"))
            name = _after_cue(text, cue.end(), words, any_case, person or acts, own or acts, acts or title)
            if name:
                found.append(name)
    all_words = list(WORD.finditer(text))

    def surname_before(index: int) -> int | None:
        """Where a surname written first starts ("Dvořáková Petra", "Novák Jan"), as forms and address
        books write it: the word right before, on the same line, on the surname list or in -ová form."""
        if not index:
            return None
        prior = all_words[index - 1]
        gap = text[prior.end():all_words[index].start()]
        value = prior.group(0)
        if gap.strip() or "\n" in gap or value[0].isupper() != all_words[index].group(0)[0].isupper():
            return None
        surname = lang.stem(fold(value)) in words.surnames or _is_surname_form(value.lower()) or fold(value) in SURNAME_BRANDS
        return prior.start() if surname else None

    for index, word in enumerate(all_words):
        value = word.group(0)
        plain = fold(value).split("'")[0]
        following = all_words[index + 1] if index + 1 < len(all_words) else None
        next_to = bool(following) and not text[word.end():following.start()].strip()
        if not value[0].isupper():
            # A name typed in a hurry, without capitals, with its surname if one seems to follow. A word
            # typed with diacritics must have them where the name has them: "daná" and "román" are no
            # Dana, Roman, while "lukaš" is Lukáš.
            if _typed_name(value.lower().replace("’", "'").split("'")[0], plain, words):
                goes_on = next_to and fold(following.group(0)) not in words.name_stop
                start = surname_before(index)
                found.append(Found("name", word.start() if start is None else start, following.end() if goes_on else word.end()))
            continue
        # The English "I" after a name is no part of it: "Tell John Smith I'm here", "John Smith I am".
        # An initial stays: "Jan I. Novák".
        joined = next_to and following.group(0)[0].isupper() and not PRONOUN_I.match(text, following.start())
        opens = index == 0 or _opens(text[all_words[index - 1].end():word.start()])
        before = fold(all_words[index - 1].group(0)) if index else ""
        key = lang.stem(plain)
        colour = plain in COLOURS and before in BRANDS
        named = (key in words.first_names or key in words.surnames or _is_surname_form(value)) and not colour
        # The word after a brand or a place in the same sentence is its model or the rest of the place
        # ("Galaxy Watch", "Karlovy Vary"), unless it is a name with no number after it: "v Praze Jan Novák".
        after_public = not opens and before in words.public and not (named and not MODEL.match(text, word.end()))
        then = fold(following.group(0)).split("'")[0] if following else ""
        modelled = bool(following) and bool(MODEL.match(text, following.end()))
        # A brand or a place on its own is none, but one with a surname after it is a name: "The other
        # driver, Milan Novák, admitted fault", "The driver was Sydney Brown", and so is a first name or a
        # place before a brand that is a surname too: "Milan Braun", "Sydney Marshall". Not a colour
        # after a brand ("Galaxy White"), nor two brands ("Bosch Siemens").
        if plain in words.public and joined and not after_public and not modelled:
            surname = then not in words.public and not (then in COLOURS and plain in BRANDS) and _a_surname_anywhere(following.group(0))
            if surname or (then in SURNAME_BRANDS and (_a_first_name_anywhere(value) or plain not in BRANDS)):
                found.append(Found("name", word.start(), following.end()))
                continue
        then_public = joined and then in words.public
        # A first name before a brand or a place is a name with its surname: "Petr Braun", "Jack London",
        # "Jana Černá". Not before a colour, which a model name can end with: "Pro Max Black".
        if (then_public and not after_public and plain not in words.public and then not in COLOURS and not modelled
                and _a_first_name_anywhere(value)):
            start = surname_before(index)
            found.append(Found("name", word.start() if start is None else start, following.end()))
            continue
        if plain in words.public or after_public or then_public:
            continue
        # A first name from the open lists counts only as written, with a capital, and not in capitals
        # throughout, where three letters are more often a short form: "Garrett Lindqvist", but "ADA". The
        # lists are long, so one after an article or before a model number is a brand: "the Bramwell
        # gaming mouse", "Bramwell K2".
        more = (plain in words.more_first and not value.isupper() and before not in ARTICLES
                and not MODEL.match(text, word.end()) and not (joined and modelled))
        known = key in words.first_names or more or (not opens and (key in words.surnames or _is_surname_form(value)))
        # Two unknown words with capitals inside a sentence are a name, unless a model number follows them,
        # or one of them is a short form in capitals that is no name: "podat Přehled OSVČ", "Přiznání DPH",
        # "certifikát VZP Point" (found 11 Nov 2026: the guide saw "podat [jméno A]" and asked which form was
        # meant). "Jana NOVÁKOVÁ" stays a name.
        then_word = following.group(0) if following else ""
        acronym = any(part.isupper() and len(part) <= 5 and not _a_name_anywhere(part) for part in (value, then_word))
        pair = (joined and not opens and min(len(value), len(then_word)) >= 3 and not acronym
                and not MODEL.match(text, following.end()))
        # At the start of a sentence every word has a capital, and "Daně" looks like "Dana".
        if (known and (not opens or joined)) or pair:
            start = surname_before(index) if key in words.first_names or more else None
            end = _particles(text, word.start(), following.end() if joined else word.end())
            found.append(Found("name", word.start() if start is None else start, end))
    return found


def _particles(text: str, start: int, end: int) -> int:
    """Where a name ends that goes on past the little words of its surname ("Niamh Ó Ceallacháin"): to
    the word with a capital after them, or after the one it already ends with."""
    if ENDS_PARTICLE.search(text, start, end):
        after = WORD_AFTER.match(text, end)
        if after and after.group("last")[0].isupper():
            end = after.end()
    after = PARTICLE_THEN.match(text, end)
    return after.end() if after and after.group("last")[0].isupper() else end


def _known(folded: str, known) -> list[Found]:
    """Every place a value found earlier in the conversation stands, in any case, with or without its cue.
    A value whose first part is nowhere in the text is skipped before a pattern is made for it, so a long
    conversation does not make one for every value it holds with each message. Nothing is cached here:
    the values are the customers' own and leave memory with their conversation."""
    found = []
    for kind, value in known:
        parts = fold(unicodedata.normalize("NFC", value).translate(SPACES)).strip(" .,;:!?").split()
        if sum(sign.isalnum() for part in parts for sign in part) < 3:
            continue  # Two signs would hide every "12" and "ok" that follows.
        if parts[0] not in folded:
            continue
        pattern = r"\s+".join(map(re.escape, parts))
        pattern = (r"(?<!\w)" if parts[0][0].isalnum() else "") + pattern + (r"(?!\w)" if parts[-1][-1].isalnum() else "")
        found += [Found(kind, *match.span()) for match in re.finditer(pattern, folded)]
    return found


def _written(match: re.Match, text: str) -> bool:
    """Whether a match of a cue row holds what its checks on the text as written want. A shape that
    ordinary words make too counts only in capitals (`caps`): "SPZ 2020 PRAHA" and "SPZ JANA 12" are
    plates, "SPZ od roku 2019" and "the 2019 model" are not."""
    return match.group("caps") is None or _capitals(text[match.start("caps"):match.end("caps")])


def _cue_matches(pattern: re.Pattern, text: str, folded: str):
    """The matches of a cue row on the folded text that pass its checks. A match that fails them gives
    way to one that starts after its first sign, so it hides no detail behind it."""
    if "caps" not in pattern.groupindex:
        yield from pattern.finditer(folded)
        return
    place = 0
    while (match := pattern.search(folded, place)) is not None:
        if _written(match, text):
            yield match
            place = max(match.end(), match.start() + 1)
        else:
            place = match.start() + 1


def _finds(text: str, lang: Language, reference=None, known=()) -> list[Found]:
    """Every find, before overlapping ones are joined."""
    text = text.translate(SPACES)
    folded = fold(text)
    words = lang.sensitive
    found = []
    for kind, pattern in EVERYWHERE:
        for match in pattern.finditer(text):
            if (kind in ("reference", "phone", "card", "birth_number", "location") and _money(text, *match.span())
                    and not (kind == "card" and _a_card(match.group(0)))):
                continue
            if kind == "reference" and DATE_TIME.fullmatch(match.group(0)):
                continue
            if "month" in pattern.groupindex and fold(match.group("month")) not in _months():
                continue
            found.append(Found(kind, *match.span()))
    if reference:
        for pattern in filter(None, (reference.pattern, reference.like)):
            found += [Found("reference", *match.span()) for match in pattern.finditer(text)]
    cued = []
    for kind, pattern in words.after:
        for match in _cue_matches(pattern, text, folded):
            if kind == "reference" and DATE_TIME.fullmatch(match.group("d")):
                continue
            # A sum after a cue is money, unless the cue is an income. A row may find a second detail
            # of the same kind after the first (`d2`).
            for group in ("d", "d2"):
                if group in pattern.groupindex and match.group(group) is not None:
                    if kind == "income" or not _money(text, *match.span(group)):
                        cued.append(Found(kind, *match.span(group)))
    # A document cue says what a number is, so its find goes first and names a tie: "passport 123456789"
    # is a document and "rodné číslo 850101/1234" a birth number, whatever else their shapes could be.
    # Other cues reach further back and the shape says more: "účet nejde, kontakt 770 123 456" is a phone.
    found = [find for find in cued if find.kind in NAMED_BY_CUE] + found
    found += [find for find in cued if find.kind not in NAMED_BY_CUE]
    for kind, pattern in words.words:
        found += [Found(kind, *match.span()) for match in pattern.finditer(folded)]
    found += _names(text, folded, lang)
    found += _known(folded, known)
    # A health or personal word wholly inside an e-mail address is part of the address, so the stand-in
    # says e-mail: "jana.tehotna@seznam.cz", "help@diabetes.org". One next to it is a find of its own.
    mails = [item for item in found if item.kind == "email"]
    if mails:
        found = [
            item for item in found
            if item.kind not in RANK or not any(mail.start <= item.start and item.end <= mail.end for mail in mails)
        ]
    return found


def scan(text: str, lang: Language, reference=None, known=()) -> list[Found]:
    """Every detail in an NFC text, in order, with overlapping ones joined under the most private kind.
    `known` holds (kind, value) pairs found earlier in the same conversation: each place such a value
    stands is a find of its kind, cue or no cue. Positions are those of the text given."""
    joined: list[Found] = []
    for item in sorted(_finds(text, lang, reference, known), key=lambda one: (one.start, -one.end)):
        if joined and item.start < joined[-1].end:
            last = joined[-1]
            kind = item.kind if RANK.get(item.kind, len(RANK)) < RANK.get(last.kind, len(RANK)) else last.kind
            joined[-1] = Found(kind, last.start, max(last.end, item.end))
        else:
            joined.append(item)
    return joined


def kinds(text: str, lang: Language, reference=None, known=()) -> list[str]:
    """What an NFC text holds, in the language's own words, for the black side of the page: the kind of
    each find that no longer one holds, so an IBAN is an account and not the card and phone shapes
    inside it, and a health or personal detail wherever it stands, also inside an address. Words
    inside an e-mail address are the e-mail."""
    labels = lang.sensitive.labels
    named = set()
    reach = mail = -1
    # The order scan() joins them in: an earlier row wins a tie.
    for _, item in sorted(enumerate(_finds(text, lang, reference, known)), key=lambda pair: (pair[1].start, -pair[1].end, pair[0])):
        if item.end > reach or (item.kind in RANK and item.end > mail):
            named.add(labels[item.kind])
        reach = max(reach, item.end)
        if item.kind == "email":
            mail = max(mail, item.end)
    return sorted(named)


def details(text: str, lang: Language, reference=None, known=()) -> list[str]:
    """The details of an NFC text themselves, longest first, so that a whole number goes before a part of it."""
    return sorted({text[item.start:item.end] for item in scan(text, lang, reference, known)}, key=len, reverse=True)


def found(text: str, lang: Language, reference=None, known=()) -> list[tuple[str, str]]:
    """(kind, value) for each detail of an NFC text, longest first: what a later message of the same
    conversation passes on as `known`."""
    pairs = {}
    for item in scan(text, lang, reference, known):
        pairs.setdefault(text[item.start:item.end], item.kind)
    return sorted(((kind, value) for value, kind in pairs.items()), key=lambda pair: len(pair[1]), reverse=True)


def _letter(index: int) -> str:
    return chr(ord("A") + index % 26) * (index // 26 + 1)


def _label(label: str, strict: bool = False) -> str:
    """A label as it may come back, on folded text. Inside brackets: each word by its first four
    letters, inflected, with a fourth vowel that may change (datum, data) and an e that may drop (účet,
    účtu). `strict`, for one without brackets, which ordinary words can look like ("tlačítko A",
    "položku A", "local A&E"): each word whole, its last vowel changed and two letters more at most
    (jména, jménem, phones)."""
    stems = []
    for word in fold(label).split():
        if strict:
            head = word[:-1] if word[-1] in "aeiouy" else word
            stems.append("".join(re.escape(sign) if sign.isalnum() else r"[^\w\s]?" for sign in head) + r"[^\W\d_]{0,2}")
            continue
        head, letters = "", 0
        for sign in word:
            letters += sign.isalnum()
            if letters > 4:
                break
            head += sign
        if letters > 4 and head[-1] in "aeiouy":
            head = head[:-1]
        stem = "".join(
            "e?" if sign == "e" and index else re.escape(sign) if sign.isalnum() else r"[^\w\s]?"
            for index, sign in enumerate(head)
        )
        stems.append(stem + r"[^\W\d_]*")
    return r"\s+".join(stems)


# The last consonant of a Czech stem that changes before -e or -i: poloha, poloze; značka, značce.
SOFTENED = (("ch", "s"), ("h", "z"), ("g", "z"), ("k", "c"))
# The endings Czech nouns and adjectives and English plurals take. A verb ending stays out, so "Tarif
# se jmenuje A." is no [jméno A].
ENDINGS = r"(?:a|e|i|o|u|y|s|es|ou|em|ech|um|am|ach|ami|im|ich|imi|emi|ovi|eho|emu|ym|ych|ymi|iho|imu)?"


@cache
def _inflected(label: str, softened: bool = True) -> re.Pattern:
    """A label in the forms Czech and English give it, on folded text, for a stand-in without brackets:
    "účtu A" for [účet A], "poloze B" for [poloha B], "data narození C" for [datum narození C]. Each word
    loses a last vowel or a Latin -um, may lose the e before its last consonant (účet, účtu; příjem,
    příjmu), may soften that consonant before -e or -i, and takes a noun's or an adjective's ending.
    Ordinary words of another label stay out: "tlačítko A" for [telefon A], "položku A" for [poloha A].
    `softened` False leaves the softened forms out, for leftover(), which knows no held letter: "páka v
    poloze P" is a gear."""
    def sign(value: str) -> str:
        return "".join(re.escape(one) if one.isalnum() else r"[^\w\s]?" for one in value)

    stems = []
    for word in fold(label).split():
        base = word[:-2] if word.endswith("um") and len(word) > 3 else word[:-1] if word[-1] in "aeiouy" else word
        dropped = re.fullmatch(r"(.*[^aeiouy])e([^aeiouy])", base)
        forms = [f"{sign(dropped[1])}e?{sign(dropped[2])}" if dropped else sign(base)]
        forms[0] += ENDINGS
        forms += [sign(base[:-len(hard)] + soft) + "[ei]" for hard, soft in SOFTENED
                  if softened and base.endswith(hard) and len(base) > len(hard)]
        stems.append(f"(?:{'|'.join(forms)})")
    return re.compile(r"\s+".join(stems))


def _labels(lang: Language) -> tuple[str, ...]:
    return tuple(sorted(set(lang.sensitive.labels.values()), key=len, reverse=True))


def _shape(lang: Language) -> re.Pattern:
    """Anything shaped like a stand-in of one language, on folded text: an optional bracket, a label in
    any form, the letters, an optional bracket."""
    return _shape_of(_labels(lang))


@cache
def _shape_of(labels: tuple[str, ...]) -> re.Pattern:
    return re.compile(
        rf"(?P<open>\[\s*+)?\b(?P<label>{'|'.join(map(_label, labels))})(?:\s*+[-–:]\s*+|\s++)"
        r"(?P<letters>(?P<one>[a-z])(?P=one){0,2})\b(?P<close>\s*+\])?"
    )


@cache
def _strict_of(labels: tuple[str, ...]) -> re.Pattern:
    """Any label as written or inflected, for a stand-in without brackets: also "na účtu B" when B is
    held under another label, so that leftover() still stops it."""
    return re.compile("|".join([_label(label, strict=True) for label in labels] + [_inflected(label, False).pattern for label in labels]))


def _stands_in(match: re.Match, text: str, lang: Language) -> bool:
    """Whether a match of _shape is a stand-in and not ordinary words. A bracket settles it. Without one
    the label must be one as it is written or inflected, and the letters capitals, not the English "I",
    nor inside round brackets, nor the start of A&E or A.S.A.P.: "jméno a příjmení", "the number I gave",
    "tlačítko A" and a stand-in the customer typed, which hide() put in round brackets."""
    if match.group("open") or match.group("close"):
        return True
    return _bare_letters(match, text) and bool(_strict_of(_labels(lang)).fullmatch(match.group("label")))


def _bare_letters(match: re.Match, text: str) -> bool:
    """Whether the letters of a match without brackets may be a stand-in's: capitals, not the English
    "I", not inside round brackets, not the start of A&E or A.S.A.P."""
    letters = text[match.start("letters"):match.end("letters")]
    before = text[match.start() - 1:match.start()] if match.start() else ""
    after = text[match.end():match.end() + 2]
    return letters.isupper() and letters != "I" and before != "(" and not after.startswith(")") and not re.match(r"&|\.\w", after)


def leftover(text: str, lang: Language) -> bool:
    """Whether a text still holds something shaped like a stand-in of this language once restore() has
    run: one Claude made up, or wrote back in a form restore() could not read. Such a text must not be
    shown or read out as it is."""
    folded = fold(text)
    if fold(lang.sensitive.kept_back) in folded:
        return True
    return any(_stands_in(match, text, lang) for match in _shape(lang).finditer(folded))


@dataclass
class Shield:
    """One call to an outside service: what it may see, and the way back to the real values. `known`
    holds (kind, value) pairs found earlier in the same conversation, hidden wherever they stand."""

    lang: Language
    reference: object = None
    known: tuple = ()
    held: dict = field(default_factory=dict)  # Stand-in to the real value.
    earlier: tuple = ()  # Languages the conversation was in before: their stand-ins are still held.

    def __post_init__(self):
        self.known = tuple(self.known)

    @property
    def spoken(self) -> tuple:
        """Every language this shield has given stand-ins in, the current one first."""
        return (self.lang, *self.earlier)

    def speak(self, lang: Language, reference: object = None) -> None:
        """The conversation goes on in another language. New text is searched by that language's rules
        and new stand-ins carry its labels ([name B]); the ones already held keep theirs ([jméno A]) and
        still come back, also when Claude writes one with the other language's label."""
        if lang.code == self.lang.code:
            return
        self.earlier = tuple(old for old in self.spoken if old.code != lang.code)
        self.lang, self.reference = lang, reference

    def _stand_in(self, kind: str, value: str) -> str:
        for token, known in self.held.items():
            if known == value:
                return token
        token = f"[{self.lang.sensitive.labels[kind]} {_letter(len(self.held))}]"
        self.held[token] = value
        return token

    def hide(self, text: str) -> str:
        """What the service may see. The text is put in NFC first, since that is what leaves, and a
        stand-in the customer typed gets round brackets, so that it never meets one given here."""
        text = unicodedata.normalize("NFC", text)
        signs = list(text)
        folded = fold(text)
        for lang in self.spoken:
            for match in _shape(lang).finditer(folded):
                if match.group("open"):
                    signs[match.start()] = "("
                if match.group("close"):
                    signs[match.end() - 1] = ")"
        text = "".join(signs)
        parts = []
        place = 0
        for item in scan(text, self.lang, self.reference, self.known):
            parts += [text[place:item.start], self._stand_in(item.kind, text[item.start:item.end])]
            place = item.end
        return "".join(parts) + text[place:]

    def _loose(self, value: str) -> str:
        """Stand-ins Claude wrote back in another form: without brackets, inflected ([jména A], účtu A),
        in another case or with other spaces. Without brackets only the label its letter is held under
        counts, in its own forms: "z účtu A" for [účet A], while "tlačítko A" stays. After a change of
        language the same kind's label in the other language counts too: [name A] for [jméno A]."""
        by_letters = {token[1:-1].rsplit(" ", 1)[1].upper(): token for token in self.held}
        folded = fold(value)
        found = sorted((match for lang in self.spoken for match in _shape(lang).finditer(folded)),
                       key=lambda match: (match.start(), -match.end()))
        parts = []
        place = 0
        for match in found:
            if match.start() < place:  # Inside one that another language's labels already read.
                continue
            token = by_letters.get(value[match.start("letters"):match.end("letters")].upper())
            if token is None:
                continue
            written = match.group("label")
            labels = self._labels_of(token[1:-1].rsplit(" ", 1)[0])
            if match.group("open") or match.group("close"):
                if not any(re.fullmatch(_label(label), written) for label in labels):
                    continue
            elif not (_bare_letters(match, value) and any(
                    re.fullmatch(_label(label, strict=True), written) or _inflected(label).fullmatch(written)
                    for label in labels)):
                continue
            parts += [value[place:match.start()], self.held[token]]
            place = match.end()
        return "".join(parts) + value[place:]

    def _labels_of(self, label: str) -> list[str]:
        """A held stand-in's label, and what the same kind is called in the other languages spoken."""
        labels = [label]
        kinds = {kind for lang in self.spoken for kind, name in lang.sensitive.labels.items() if name == label}
        for lang in self.spoken:
            labels += [name for kind, name in lang.sensitive.labels.items() if kind in kinds and name not in labels]
        return labels

    def restore(self, value):
        """The real values back, in anything that came home."""
        if isinstance(value, str):
            for token, real in self.held.items():
                value = re.sub(re.escape(token), lambda _: real, value, flags=re.I)
            return self._loose(value) if self.held else value
        if isinstance(value, list):
            return [self.restore(item) for item in value]
        if isinstance(value, dict):
            return {key: self.restore(item) for key, item in value.items()}
        return value
