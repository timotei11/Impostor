"""Încărcarea cuvintelor și a traducerilor.

O limbă nouă înseamnă două fișiere: data/words_<cod>.json și data/ui_<cod>.json.
Textele interfeței sunt scrise în română, iar ui_<cod>.json le mapează
la traducere: {"Joacă": "Play"}. Ce lipsește rămâne în română.
"""
import json
from functools import lru_cache

from config import DATA_DIR


@lru_cache(maxsize=None)
def load_words(language):
    with open(DATA_DIR / f"words_{language}.json", encoding="utf-8") as handle:
        return json.load(handle)["categories"]


@lru_cache(maxsize=None)
def load_ui(language):
    path = DATA_DIR / f"ui_{language}.json"
    if not path.exists():
        return {}
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def translate(language, text, **values):
    text = load_ui(language).get(text, text)
    return text.format(**values) if values else text


def category_ids(language):
    return [category["id"] for category in load_words(language)]


def category_summaries(language):
    """Datele publice despre categorii, fără perechile de cuvinte."""
    return [
        {"id": c["id"], "name": c["name"], "icon": c["icon"], "count": len(c["pairs"])}
        for c in load_words(language)
    ]


def category_name(language, category_id):
    return next(c["name"] for c in load_words(language) if c["id"] == category_id)


def pairs_for(language, selected):
    """Toate perechile din categoriile alese, ca (id_categorie, pereche)."""
    return [
        (c["id"], pair)
        for c in load_words(language)
        if c["id"] in selected
        for pair in c["pairs"]
    ]
