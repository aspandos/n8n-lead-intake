"""Languages as data. What the engine reads and writes in one language sits in lang/<code>.toml:
yes and no, dates, amounts, greetings, the words that stop a form. How words are cut for keyword
search is code, in `tokenizer`. A business adds its own sentences in its folder (see profile.py).
"""

from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path
from typing import Callable

from .. import czech, english

FOLDER = Path(__file__).parent
DEFAULT = "cs"


@dataclass(frozen=True)
class Sensitive:
    """What counts as a personal detail in one language. sensitive.py holds the rules for all of them."""

    labels: dict  # What stands in for a detail, by kind.
    kept_back: str  # What stands in for a whole private message.
    strong_name: re.Pattern  # After this any word is a name.
    weak_name: re.Pattern  # After this a word with a capital is a name, unless it is a brand or a place.
    person_name: re.Pattern  # After a title, a relative or a sign-off a word with a capital is a name.
    name_stop: frozenset[str]
    first_names: frozenset[str]  # By stem, so that a declined name is found too.
    first_plain: frozenset[str]  # As they stand, for names typed without a capital.
    # Without diacritics to the names as written, lowercase, for a word typed with some ("daná" is no Dana).
    first_lower: dict[str, tuple[str, ...]]
    surnames: frozenset[str]
    public: frozenset[str]  # Two words with capitals that are a place or a product and no person.
    words: tuple[tuple[str, re.Pattern], ...]
    after: tuple[tuple[str, re.Pattern], ...]
    # What may follow a name after a cue of one's own, on folded text: a verb ("I am Sydney calling",
    # "Jsem Braun nabořil jsem…"), so that a brand or a place before it is a name too.
    name_then: re.Pattern | None = None
    # More first names from open lists (more_first_names.txt), lowercase and without diacritics. A word is
    # one of them only as written and with a capital: never by its stem, never typed in lower case.
    more_first: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Language:
    code: str
    name: str
    greeting: str
    greeting_join: str
    greeting_lower: bool
    too_long_note: str
    packet_label: str
    yes_word: str
    no_word: str
    unset_word: str
    date_format: str
    customer_role: str
    assistant_role: str
    thousands_comma: bool
    long_text: int  # A first message this long already says what happened, beyond asking for the form.
    quick: dict
    months: dict
    weekdays: dict
    number_words: dict
    dates: tuple[re.Pattern, ...]
    relative: tuple[tuple[re.Pattern, int], ...]
    weekday_pattern: re.Pattern
    yes: re.Pattern
    no: re.Pattern
    no_reference: re.Pattern
    no_limit: re.Pattern
    have_none: re.Pattern
    greeting_pattern: re.Pattern
    goodbye: re.Pattern
    wants_human: re.Pattern
    wants_cancel: re.Pattern
    unknown: re.Pattern
    promise: re.Pattern
    thousand_unit: re.Pattern
    money_in_text: tuple[re.Pattern, ...]
    money_bare: re.Pattern
    count_in_text: re.Pattern
    injection: re.Pattern | None
    month_names: tuple[str, ...] = field(default=())
    spoken: dict = field(default_factory=dict)  # Words a voice says for signs it would misread.
    sensitive: Sensitive | None = None

    def format_date(self, date) -> str:
        name = self.month_names[date.month - 1] if self.month_names else ""
        return self.date_format.format(day=date.day, month=date.month, month_name=name, year=date.year)

    def tokenizer(self) -> tuple[Callable[[str], list[str]], Callable[[str], list[str]]]:
        """(the tokens search uses, the plain baseline that shows what normalising adds)."""
        return (english.tokens, english.tokens_raw) if self.code == "en" else (czech.tokens, czech.tokens_raw)

    def stem(self, word: str) -> str:
        return english.stem(word) if self.code == "en" else czech.stem(word)


def _sensitive(raw: dict, code: str) -> Sensitive:
    stem = english.stem if code == "en" else czech.stem

    def plain(names: str) -> frozenset[str]:
        return frozenset(czech.strip_diacritics(name.lower()) for name in names.split())

    def stems(names: str) -> frozenset[str]:
        return frozenset(stem(name) for name in plain(names))

    def patterns(section: dict) -> tuple[tuple[str, re.Pattern], ...]:
        return tuple((kind, re.compile(pattern)) for kind, rows in section.items() for pattern in rows)

    first_names = f"{raw['first_names']} {(FOLDER / 'world_names.txt').read_text(encoding='utf-8')}"
    written: dict[str, tuple[str, ...]] = {}
    for name in dict.fromkeys(name.lower() for name in first_names.split()):
        written[czech.strip_diacritics(name)] = (*written.get(czech.strip_diacritics(name), ()), name)
    return Sensitive(
        labels=raw["labels"],
        kept_back=raw["kept_back"],
        strong_name=re.compile(raw["names"]["strong"]),
        weak_name=re.compile(raw["names"]["weak"]),
        person_name=re.compile(raw["names"]["person"]),
        name_stop=frozenset(raw["name_stop"].split()),
        first_names=stems(first_names),
        first_plain=plain(first_names),
        first_lower=written,
        surnames=stems(raw["surnames"]),
        public=plain(raw["public"]),
        words=patterns(raw["words"]),
        after=patterns(raw["after"]),
        name_then=re.compile(raw["names"]["then"]) if raw["names"].get("then") else None,
        more_first=_more_first() - plain(first_names),
    )


@cache
def _more_first() -> frozenset[str]:
    path = FOLDER / "more_first_names.txt"
    if not path.exists():
        return frozenset()
    lines = path.read_text(encoding="utf-8").splitlines()
    return frozenset(czech.strip_diacritics(line.strip().lower()) for line in lines if line.strip() and not line.startswith("#"))


def _read(code: str) -> Language:
    raw = tomllib.loads((FOLDER / f"{code}.toml").read_text(encoding="utf-8-sig"))
    missing = {"yes", "no", "today", "yesterday", "unknown", "human", "cancel"} - set(raw["quick"])
    if missing:
        raise ValueError(f"lang/{code}.toml: [quick] needs {sorted(missing)}")
    if "{month_name}" in raw["date_format"] and not raw.get("month_names"):
        raise ValueError(f"lang/{code}.toml: date_format uses {{month_name}}, so month_names is needed")
    p = raw["patterns"]
    months = "|".join(sorted(raw["months"], key=len, reverse=True))
    weekdays = "|".join(raw["weekdays"])
    return Language(
        code=raw["code"],
        name=raw["name"],
        greeting=raw["greeting"],
        greeting_join=raw["greeting_join"],
        greeting_lower=raw["greeting_lower"],
        too_long_note=raw["too_long_note"],
        packet_label=raw["packet_label"],
        yes_word=raw["yes_word"],
        no_word=raw["no_word"],
        unset_word=raw["unset_word"],
        date_format=raw["date_format"],
        customer_role=raw["customer_role"],
        assistant_role=raw["assistant_role"],
        thousands_comma=raw["thousands_comma"],
        long_text=raw["long_text"],
        quick=raw["quick"],
        months=raw["months"],
        weekdays=raw["weekdays"],
        number_words=raw["number_words"],
        dates=tuple(re.compile(pattern.replace("{months}", months)) for pattern in raw["dates"]["patterns"]),
        relative=tuple((re.compile(row["pattern"]), row["days"]) for row in raw["dates"]["relative"]),
        weekday_pattern=re.compile(rf"\b({weekdays})\b"),
        yes=re.compile(p["yes"]),
        no=re.compile(p["no"]),
        no_reference=re.compile(p["no_reference"]),
        no_limit=re.compile(p["no_limit"]),
        have_none=re.compile(p["have_none"]),
        greeting_pattern=re.compile(p["greeting"]),
        goodbye=re.compile(p["goodbye"]),
        wants_human=re.compile(p["wants_human"]),
        wants_cancel=re.compile(p["wants_cancel"]),
        unknown=re.compile(p["unknown"]),
        promise=re.compile(p["promise"]),
        thousand_unit=re.compile(p["thousand_unit"]),
        money_in_text=tuple(re.compile(pattern) for pattern in p["money_in_text"]),
        money_bare=re.compile(p["money_bare"]),
        count_in_text=re.compile(p["count_in_text"]),
        injection=re.compile("|".join(p["injection"])) if p.get("injection") else None,
        month_names=tuple(raw.get("month_names", ())),
        spoken=raw["spoken"],
        sensitive=_sensitive(raw["sensitive"], code),
    )


@cache
def get(code: str = DEFAULT) -> Language:
    return _read(code)


def available() -> list[str]:
    """Every language the engine can read, the default first."""
    return sorted((path.stem for path in FOLDER.glob("*.toml")), key=lambda code: code != DEFAULT)
