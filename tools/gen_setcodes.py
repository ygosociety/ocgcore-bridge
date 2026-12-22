#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Generates data/setcodes.json: what a YGOPRODeck card list lacks of EDOPro's card data.

cards.json (YGOPRODeck) carries one archetype *name* per card, never the numeric
setcodes the card scripts check with Card:IsSetCard, so sub-archetypes
("Sky Striker Ace" 0x1115 under "Sky Striker" 0x115), cards in several
archetypes and archetype names that don't normalize onto a SET_ constant had
no setcode at all. EDOPro's own database (ProjectIgnis/BabelCDB, the data these
scripts are written against) has them: `datas.setcode` packs up to four 16-bit
setcodes into one 64-bit integer. It also has `datas.alias`, which cards.json
lacks: "This card is always treated as X" (Fallen of the White Dragon as
Fallen of Albaz) and artworks of one card; every non-zero alias is written.
And its tokens ("tokens": code -> [type, atk, def, level, race, attribute], the
database's own values): cards.json lists some of them without stats, and a
script can only Special Summon a token the engine has data for (Nibiru's Primal
Being Token).

A card with no archetype is written with an empty setcode list, so the bridge
does not derive one from the archetype name cards.json gives it ("E - Emergency
Call" is no "Elemental HERO" card). An aliased row without setcodes is left out
when its alias has some: the engine reads the alias's.

"stats" (code -> [atk, def, level, race, attribute]) are the values cards.json
does not have: Trap and Spell Cards that become monsters, and monsters it lists
with no Level/Rank or 0 (Ultimaya Tzolkin's original Level "is always treated as
12"; a new card listed without stats). "typeBits" (code -> bits to add) are the type bits it does not have:
"cannot be Normal Summoned" (TYPE_SPSUMMON), and sub-types missing from one card.

    python3 tools/gen_setcodes.py [--keep FILE] <BabelCDB dir> <BabelCDB commit> [cards.json] > setcodes.json

--keep: a setcodes.json generated before, e.g. from a commit with pre-release
databases this one lacks: its setcodes, aliases and byName entries stay as they
are and this run only adds to them.

With cards.json, a card it lists under a code no database has (a new TCG
passcode, e.g. Angelechy Opposition 86457955, that EDOPro still keeps under
its pre-release id 101402094 and pre-release/c101402094.lua) is matched by
exact name: its alias becomes the database's id (so the bridge loads that
script and IsCode matches the id other scripts list) and it takes its setcodes.

<BabelCDB dir> holds cards.cdb and optionally release-*.cdb / prerelease-*.cdb
(Rush and skill databases are not read). A card is taken from the first
database that has it: cards.cdb, then release-*, then prerelease-*.
"""
import argparse
import glob
import json
import os
import sqlite3
import sys

TYPE_MONSTER = 0x1
TYPE_SPSUMMON = 0x2000000
TYPE_TOKEN = 0x4000
TYPE_LINK = 0x4000000
# The sub-types cards.json names: in "typeline" (monsters), in "race" (Spells and Traps).
MONSTER_BITS = {
    "Normal": 0x10, "Effect": 0x20, "Fusion": 0x40, "Ritual": 0x80, "Spirit": 0x200, "Union": 0x400,
    "Gemini": 0x800, "Tuner": 0x1000, "Synchro": 0x2000, "Flip": 0x200000, "Toon": 0x400000,
    "Xyz": 0x800000, "Pendulum": 0x1000000, "Link": 0x4000000,
}
SPELL_TRAP_BITS = {
    "Ritual": 0x80, "Quick-Play": 0x10000, "Continuous": 0x20000, "Equip": 0x40000, "Field": 0x80000,
    "Counter": 0x100000,
}


def missing_type_bits(card: dict, db_type: int) -> int:
    """The sub-type bits of the database's type that the cards.json entry does not name."""
    if db_type & TYPE_MONSTER:
        bits, words = MONSTER_BITS, card.get("typeline")
        if not words:  # without a typeline the bridge reads "type": leave it alone
            return 0
    else:
        bits, words = SPELL_TRAP_BITS, [card.get("race")]
    return sum(bit for word, bit in bits.items() if db_type & bit and word not in words)


def unpack(packed: int) -> list[int]:
    out = []
    for i in range(4):
        code = (packed >> (16 * i)) & 0xFFFF
        if code:
            out.append(code)
    return out


def main() -> None:
    args = argparse.ArgumentParser(description="Generates data/setcodes.json (see the top of this file).")
    args.add_argument("--keep", metavar="FILE", help="keep this setcodes.json's setcodes, aliases and byName entries")
    args.add_argument("src", metavar="BabelCDB-dir")
    args.add_argument("commit", metavar="BabelCDB-commit")
    args.add_argument("cards_json", metavar="cards.json", nargs="?")
    opts = args.parse_args()
    src, commit, cards_json = opts.src, opts.commit, opts.cards_json
    dbs = [os.path.join(src, "cards.cdb")]
    dbs += sorted(glob.glob(os.path.join(src, "release-*.cdb")))
    dbs += sorted(p for p in glob.glob(os.path.join(src, "prerelease-*.cdb")) if "rush" not in os.path.basename(p))
    setcodes: dict[str, list[int]] = {}
    aliases: dict[str, int] = {}
    seen: set[str] = set()
    by_name: dict[str, tuple[int, list[int]]] = {}
    # names only an aliased row carries (a pre-release card that is an alias of its final
    # printing but is the one with a script under its own id): a fallback to by_name
    by_name_aliased: dict[str, tuple[int, list[int]]] = {}
    tokens: dict[str, list[int]] = {}
    # code -> (type, [atk, def, level, race, attribute])
    data: dict[str, tuple[int, list[int]]] = {}
    for db in dbs:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        for row in con.execute("SELECT id, type, atk, def, level, race, attribute FROM datas WHERE type & 0x4000 != 0"):
            tokens.setdefault(str(row[0]), [int(row[1]), int(row[2]), int(row[3]), int(row[4]) & 0xFF, int(row[5]), int(row[6])])
        for card_id, packed, name, alias in con.execute("SELECT d.id, d.setcode, t.name, d.alias FROM datas d JOIN texts t ON t.id = d.id"):
            (by_name if not alias else by_name_aliased).setdefault(name, (int(card_id), unpack(packed or 0)))
        for card_id, packed, alias, kind, *stats in con.execute("SELECT id, setcode, alias, type, atk, def, level, race, attribute FROM datas"):
            key = str(card_id)
            if key in seen:
                continue
            seen.add(key)
            setcodes[key] = unpack(packed or 0)
            if alias:
                aliases[key] = int(alias)
            stats = [int(v) for v in stats]
            stats[2] &= 0xFF  # the Pendulum Scales are above the Level
            data[key] = (int(kind), stats)
        con.close()
    stats_table = {key: stats for key, (kind, stats) in data.items() if not kind & TYPE_MONSTER and any(stats)}
    type_bits = {key: TYPE_SPSUMMON for key, (kind, _) in data.items() if kind & TYPE_SPSUMMON}
    renamed: dict[str, int] = {}

    def add_card_data(card: dict, db_key: str) -> None:
        key = str(card["id"])
        kind, stats = data[db_key]
        monster_level = stats[2] if kind & TYPE_MONSTER and not kind & (TYPE_LINK | TYPE_TOKEN) else 0
        if db_key in stats_table or (not card.get("level") and monster_level):
            stats_table[key] = stats
        bits = (kind & TYPE_SPSUMMON) | missing_type_bits(card, kind)
        if bits:
            type_bits[key] = bits

    if cards_json:
        with open(cards_json) as f:
            listed = json.load(f)
        for card in listed["data"] if isinstance(listed, dict) else listed:
            key = str(card["id"])
            name = card.get("name")
            if key in data:
                add_card_data(card, key)
                continue
            if name not in by_name and name not in by_name_aliased:
                continue
            db_id, codes = by_name.get(name) or by_name_aliased[name]
            if db_id == card["id"]:
                continue
            aliases[key] = db_id
            renamed[key] = db_id
            setcodes[key] = codes
            add_card_data(card, str(db_id))
    kept = {}
    if opts.keep:
        with open(opts.keep) as f:
            kept = json.load(f)
        for table, name in ((setcodes, "setcodes"), (aliases, "aliases"), (renamed, "byName")):
            table.update(kept[name])
    for key in [k for k, codes in setcodes.items() if not codes and setcodes.get(str(aliases.get(k)))]:
        del setcodes[key]
    out = {
        "source": f"ProjectIgnis/BabelCDB@{commit}",
        "databases": [os.path.basename(p) for p in dbs],
        **({"kept": kept["source"]} if kept else {}),
        "setcodes": dict(sorted(setcodes.items(), key=lambda kv: int(kv[0]))),
        "aliases": dict(sorted(aliases.items(), key=lambda kv: int(kv[0]))),
        # cards.json codes no database has, mapped by name (a subset of aliases)
        "byName": dict(sorted(renamed.items(), key=lambda kv: int(kv[0]))),
        "tokens": dict(sorted(tokens.items(), key=lambda kv: int(kv[0]))),
        "stats": dict(sorted(stats_table.items(), key=lambda kv: int(kv[0]))),
        "typeBits": dict(sorted(type_bits.items(), key=lambda kv: int(kv[0]))),
    }
    json.dump(out, sys.stdout, separators=(",", ":"))
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
