"""Czech text normalisation for keyword search.

Czech words change their endings (nehoda, nehody, nehodě, nehodu), so plain keyword search misses
most matches. The light stemmer below cuts common case endings, after the idea of Dolamic and
Savoy's light Czech stemmer (written from the published rules, not copied code). It is deliberately
rough: it only has to make two forms of one word collapse to the same key.
"""

from __future__ import annotations

import re
import unicodedata

STOPWORDS = {
    "a", "aby", "ale", "ani", "asi", "az", "bez", "bude", "budu", "by", "byl", "byla", "bylo",
    "byt", "co", "coz", "do", "ho", "i", "ja", "jak", "jake", "jaky", "je", "jeho", "jej", "jen",
    "jeste", "ji", "jsem", "jsme", "jsou", "jste", "k", "kam", "kde", "kdo", "kdy", "kdyz", "ke",
    "ktera", "ktere", "ktery", "ma", "mam", "mame", "mate", "me", "mi", "mne", "mohu", "muj",
    "muze", "my", "na", "nad", "nam", "nas", "ne", "nebo", "neni", "nez", "nic", "o", "od",
    "on", "ona", "ono", "pak", "po", "pod", "pokud", "pro", "proc", "protoze", "pri", "s", "se",
    "si", "sve", "ta", "tak", "take", "tam", "te", "ted", "tedy", "ten", "to", "toho", "tom",
    "tomu", "tu", "ty", "u", "uz", "v", "ve", "vam", "vas", "vase", "vsak", "vy", "z", "za", "ze",
    "zda", "dobry", "den", "prosim", "dekuji",
}

# Longest first, so that the longest matching ending is cut.
SUFFIXES = (
    "atech", "etem", "atum", "emi", "ich", "ych", "imi", "ymi", "ami", "ata", "ete", "aty", "ove",
    "ovi", "ech", "ich", "eho", "emu", "iho", "imu", "ou", "um", "em", "am", "at", "im", "ym", "es",
    "os", "us", "ho", "mu",
    "a", "e", "i", "o", "u", "y",
)
MIN_STEM = 3


def strip_diacritics(text: str) -> str:
    decomposed = unicodedata.normalize("NFD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def stem(word: str) -> str:
    """Cut one case ending and soften the last consonant change (ruka/ruce, noha/noze)."""
    for suffix in SUFFIXES:
        if word.endswith(suffix) and len(word) - len(suffix) >= MIN_STEM:
            word = word[: -len(suffix)]
            break
    for a, b in (("ck", "c"), ("zk", "z"), ("sk", "s"), ("c", "k"), ("z", "h")):
        if word.endswith(a) and len(word) > MIN_STEM:
            word = word[: -len(a)] + b
            break
    return word


def tokens_raw(text: str) -> list[str]:
    """Baseline: lowercase words, nothing else. Used to show what normalisation adds."""
    return re.findall(r"[^\W_]+", text.lower())


def tokens(text: str) -> list[str]:
    """Lowercase, no diacritics, no stop words, stemmed."""
    plain = strip_diacritics(text.lower())
    return [stem(word) for word in re.findall(r"[^\W_]+", plain) if word not in STOPWORDS]
