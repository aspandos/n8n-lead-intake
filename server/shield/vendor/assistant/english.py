"""English text normalisation for keyword search, the counterpart of czech.py.

English words change little, so a light stemmer is enough: it cuts plurals and the common verb
endings. It only has to make two forms of one word collapse to the same key.
"""

from __future__ import annotations

import re

from .czech import strip_diacritics

STOPWORDS = {
    "a", "about", "after", "all", "also", "am", "an", "and", "any", "are", "as", "at", "be", "been",
    "before", "but", "by", "can", "could", "did", "do", "does", "for", "from", "get", "had", "has",
    "have", "he", "hello", "her", "here", "hi", "his", "how", "i", "if", "in", "into", "is", "it",
    "its", "just", "me", "more", "much", "my", "no", "not", "of", "on", "or", "our", "out", "over",
    "please", "she", "should", "so", "some", "than", "thank", "thanks", "that", "the", "their",
    "them", "then", "there", "these", "they", "this", "those", "to", "up", "us", "was", "we", "were",
    "what", "when", "where", "which", "who", "why", "will", "with", "would", "you", "your",
}

MIN_STEM = 3


def stem(word: str) -> str:
    """Plurals first, then -ing and -ed, then a silent e so that insure and insured meet."""
    if word.endswith("ies") and len(word) > 4:
        word = word[:-3] + "y"
    elif word.endswith(("ches", "shes", "sses", "xes")):
        word = word[:-2]
    elif word.endswith("s") and not word.endswith(("ss", "us", "is")) and len(word) > MIN_STEM:
        word = word[:-1]
    for suffix in ("ing", "ed"):
        if word.endswith(suffix) and len(word) - len(suffix) >= MIN_STEM:
            word = word[: -len(suffix)]
            if len(word) > 3 and word[-1] == word[-2] and word[-1] not in "aeiouls":
                word = word[:-1]
            break
    if word.endswith("e") and len(word) > 3:
        word = word[:-1]
    return word


def tokens_raw(text: str) -> list[str]:
    """Baseline: lowercase words, nothing else."""
    return re.findall(r"[^\W_]+", text.lower())


def tokens(text: str) -> list[str]:
    """Lowercase, no stop words, stemmed."""
    plain = strip_diacritics(text.lower()).replace("'", "")
    return [stem(word) for word in re.findall(r"[^\W_]+", plain) if word not in STOPWORDS]
