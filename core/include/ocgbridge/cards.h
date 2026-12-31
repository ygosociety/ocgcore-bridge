// SPDX-License-Identifier: AGPL-3.0-or-later
// Card data for the engine's card reader.
//
// Two sources:
//  - a YGOPRODeck-style JSON card list ({ "data": [ { id, type, race, ... } ] }),
//    with an optional setcodes supplement (data/setcodes.json, generated from
//    BabelCDB by tools/gen_setcodes.py) and the archetype constants of the
//    card scripts as a fallback for archetype membership;
//  - BabelCDB / EDOPro .cdb databases (SQLite), when built with SQLite.
// Sources add up: a code loaded twice keeps the first entry.
#pragma once
#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace ocgbridge {

struct CardEntry {
    uint32_t code{0};
    uint32_t type{0};
    int32_t  attack{0};
    int32_t  defense{0};
    // The Level / Rank / Link Rating alone; the scales are lscale and rscale.
    uint32_t level{0};
    uint64_t race{0};
    uint32_t attribute{0};
    uint32_t lscale{0};
    uint32_t rscale{0};
    uint32_t link_marker{0};
    uint32_t alias{0};
    // Archetype setcodes (Card:IsSetCard), at most four.
    std::vector<uint16_t> setcodes;
    // Hand the engine (lscale << 24) | (rscale << 16) | level instead of
    // `level`. The engine takes that whole number as the Level, so no source
    // sets it.
    bool pack_scales{false};
    // Not in the list itself: the number a listed card's alias names, with that
    // card's data. Defaults version 1 does not know it.
    bool added{false};
    // The alias by defaults version 1, and where a missing script is looked for;
    // 0: `alias`.
    uint32_t former_alias{0};
};

struct JsonSourceOptions {
    // The setcodes supplement ({ "setcodes", "aliases", "tokens", "stats",
    // "typeBits" }); empty = none.
    std::string setcodes_json;
    // archetype_setcode_constants.lua of the card scripts: an archetype NAME
    // ("Elemental HERO") becomes SET_ELEMENTAL_HERO's value when the supplement
    // has no setcodes for the card; empty = none.
    std::string archetype_constants;
};

class CardDatabase {
public:
    // Returns the number of cards the source added; -1 (with `error`) when it
    // could not be read.
    long load_ygoprodeck_json(const std::string& path, const JsonSourceOptions& opts, std::string* error = nullptr);
    // The same, read by a child process that sends only the cards back: the parsed
    // list is about ten times their size, and its freed memory would stay with
    // this process and every fork of it.
    long load_ygoprodeck_json_apart(const std::string& path, const JsonSourceOptions& opts, std::string* error = nullptr);
    long load_cdb(const std::string& path, std::string* error = nullptr);
    static bool cdb_supported();

    const CardEntry* find(uint32_t code) const;
    const std::map<uint32_t, CardEntry>& all() const { return cards_; }
    // A card's other artwork codes (JSON source: its card_images ids).
    const std::vector<uint32_t>* art_codes(uint32_t code) const;
    size_t size() const { return cards_.size(); }
    void add(const CardEntry& e) { keep(e); }
    void clear() { cards_.clear(); art_codes_.clear(); }

private:
    // A card already loaded stays, unless it was only `added`. True for a new code.
    bool keep(CardEntry e);

    std::map<uint32_t, CardEntry> cards_;
    std::map<uint32_t, std::vector<uint32_t>> art_codes_;
};

} // namespace ocgbridge
