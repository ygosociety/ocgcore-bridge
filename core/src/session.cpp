// SPDX-License-Identifier: AGPL-3.0-or-later
#include "internal.h"

#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <set>
#include <stdexcept>

#include <fcntl.h>
#include <unistd.h>

namespace fs = std::filesystem;

namespace ocgbridge {

std::optional<uint64_t> rules_flags(const std::string& name) {
    if (name == "mr1") return static_cast<uint64_t>(DUEL_MODE_MR1);
    if (name == "mr2") return static_cast<uint64_t>(DUEL_MODE_MR2);
    if (name == "mr3") return static_cast<uint64_t>(DUEL_MODE_MR3);
    if (name == "mr4") return static_cast<uint64_t>(DUEL_MODE_MR4);
    if (name == "mr5") return static_cast<uint64_t>(DUEL_MODE_MR5);
    if (name == "goat") return static_cast<uint64_t>(DUEL_MODE_GOAT);
    if (name == "speed") return static_cast<uint64_t>(DUEL_MODE_SPEED);
    if (name == "rush") return static_cast<uint64_t>(DUEL_MODE_RUSH);
    return std::nullopt;
}

std::array<uint64_t, 4> expand_seed(uint64_t seed) {
    std::array<uint64_t, 4> out{};
    uint64_t x = seed;
    for (auto& w : out) {
        uint64_t z = (x += 0x9E3779B97F4A7C15ULL);
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
        w = z ^ (z >> 31);
    }
    return out;
}

ResponderConfig::ResponderConfig() {
    hold_msgs = { MSG_SELECT_CARD, MSG_SELECT_TRIBUTE, MSG_SELECT_UNSELECT_CARD, MSG_SELECT_EFFECTYN,
                  MSG_SELECT_YESNO, MSG_SELECT_OPTION, MSG_SELECT_POSITION, MSG_SELECT_PLACE };
}

// ── ocgcore callbacks ────────────────────────────────────────────────────────

namespace {

void card_reader_cb(void* payload, uint32_t code, OCG_CardData* out) {
    static_cast<const Session*>(payload)->read_card(code, out);
}

// duel::random is private and has no setter. Naming a private member in an
// explicit instantiation is allowed: this one hands out the pointer to it.
struct DuelRandom {
    using Member = RNG::Xoshiro256StarStar duel::*;
    friend Member member(DuelRandom);
};
template <DuelRandom::Member M>
struct DuelRandomIs {
    friend DuelRandom::Member member(DuelRandom) { return M; }
};
template struct DuelRandomIs<&duel::random>;

// A card in the Main Deck of `player` anywhere in a prompt (prompt_json).
bool lists_deck_card(const json& j, int player) {
    if (j.is_object() && j.value("loc", 0) == LOCATION_DECK && j.value("ctrl", -1) == player) return true;
    if (j.is_structured()) for (const auto& v : j) if (lists_deck_card(v, player)) return true;
    return false;
}

// The events that can still be answered at a chain prompt.
std::array<event_list*, 4> open_events(processor& core) {
    return {&core.point_event, &core.instant_event, &core.full_event, &core.delayed_activate_event};
}

// Why a card cannot change places with another now: nullptr when it can. An exchange
// is right for a card on which nothing in the duel depends but the place it is in.
// `coming`: it is the card that takes a place, not only one that leaves it.
const char* bound(duel& d, card* c, bool coming) {
    auto& core = d.game_field->core;
    if (c->owner != c->current.controler) return "belongs to the other player";
    if (c->is_position(POS_FACEUP) || c->is_affected_by_effect(EFFECT_PUBLIC)) return "is face-up";
    if (c->is_extra_deck_monster() || (c->data.type & TYPE_TOKEN)) return "is not a Main Deck card";
    if (c->is_status(STATUS_CHAINING) || c == core.attacker || c == core.attack_target) return "is in a chain or an attack";
    if (!c->counters.empty() || !c->xyz_materials.empty() || !c->equiping_cards.empty() || c->equiping_target || !c->relations.empty()
        || !c->effect_target_owner.empty() || !c->effect_target_cards.empty() || !c->attacked_cards.empty() || !c->battled_cards.empty())
        return "is tied to another card or has counters";
    if (c->is_status(STATUS_EFFECT_REPLACED)) return "has an effect applied to it";
    const auto granted = [&](const effect* e) { // set_places gives and takes these again
        for (const auto& [grant, gains] : d.game_field->effects.grant_effect.sorted)
            if (const auto g = gains->find(c); g != gains->end() && g->second == e) return true;
        return false;
    };
    for (const auto& [e, it] : c->indexer)
        if (!granted(e) && (!e->is_flag(EFFECT_FLAG_INITIAL) || e->owner != c || e->copy_id)) return "has an effect applied to it";
    // Links and triggers are tied to their cards. Those in the hand end when the card
    // leaves; an optional one is also looked at again when its player is asked.
    constexpr uint32_t noted = EFFECT_TYPE_TRIGGER_F | EFFECT_TYPE_QUICK_F;
    const auto in_hand = [](const effect* e, uint32_t type) { return (e->type & type) && (e->range & LOCATION_HAND); };
    for (const auto& [e, id] : c->relate_effect)
        if (e->get_handler() != c || !in_hand(e, EFFECT_TYPE_TRIGGER_O | (coming ? 0 : noted))) return "is in a chain or an attack";
    // Other effects are noted for the cards that are there when their event happens.
    if (coming) for (const auto* events : open_events(core))
        for (const auto& ev : *events)
            for (const auto& [code, e] : c->field_effect)
                if (code == ev.event_code && (in_hand(e, noted) || (in_hand(e, EFFECT_TYPE_QUICK_O) && e->is_flag(EFFECT_FLAG_DELAY))))
                    return "answers to an event that can be answered now";
    const auto has = [&](const owned_lua<group>& g) { return g && g->has_card(c); };
    for (const auto& ch : core.current_chain)
        if (has(ch.target_cards) || has(ch.evt.event_cards)) return "is in a chain or an attack";
    for (const card* other : d.cards) if (other->relations.count(c)) return "is tied to another card or has counters";
    for (const effect* e : d.effects) {
        if (!e->label_object || e->handler == c) continue;
        auto* o = static_cast<lua_obj*>(d.lua->get_ref_object(e->label_object));
        if (o && (o == c || (o->lua_type == LuaParam::GROUP && static_cast<group*>(o)->has_card(c)))) return "is kept by an effect";
    }
    return nullptr;
}

// The list of `player`'s cards in a location; nullptr when it has none.
card_vector* cards_in(field& f, uint8_t player, uint8_t loc) {
    auto& p = f.player[player];
    switch (loc) {
        case LOCATION_MZONE: return &p.list_mzone;
        case LOCATION_SZONE: return &p.list_szone;
        case LOCATION_GRAVE: return &p.list_grave;
        case LOCATION_HAND: return &p.list_hand;
        case LOCATION_REMOVED: return &p.list_remove;
        case LOCATION_EXTRA: return &p.list_extra;
        case LOCATION_DECK: return &p.list_main;
        default: return nullptr;
    }
}

// The exchange for `places`, all of one player: the cards that leave their place,
// each with the card that comes there.
std::vector<std::pair<card*, card*>> exchange(duel& d, const std::vector<PlaceCard>& places) {
    std::vector<std::pair<card*, card*>> seats;
    std::set<card*> placed;
    card_vector from; // the cards of the places, then the Main Deck from the bottom
    const auto name = [](const PlaceCard& p) { return "ctrl " + std::to_string(p.ctrl) + ", loc " + std::to_string(p.loc) + ", seq " + std::to_string(p.seq); };
    for (const auto& p : places) {
        const bool hidden = p.loc == LOCATION_HAND || p.loc == LOCATION_MZONE || p.loc == LOCATION_SZONE;
        const auto* cards = hidden ? cards_in(*d.game_field, p.ctrl, p.loc) : nullptr;
        card* c = cards && p.seq < cards->size() ? (*cards)[p.seq] : nullptr;
        if (!c) throw std::invalid_argument("no card in the hand or on the field at " + name(p));
        if (std::count(from.begin(), from.end(), c)) throw std::invalid_argument("given twice: " + name(p));
        from.push_back(c);
        if (c->data.code == p.code) placed.insert(c);
        seats.push_back({c, c->data.code == p.code ? c : nullptr});
    }
    const card_vector there = from;
    if (!places.empty()) for (card* c : d.game_field->player[places[0].ctrl].list_main) from.push_back(c);
    for (size_t i = 0; i < places.size(); ++i) {
        if (seats[i].second) continue;
        const auto& p = places[i];
        const char* why = bound(d, seats[i].first, false);
        if (why) throw std::runtime_error("the card at " + name(p) + " " + why);
        const std::string code = "card " + std::to_string(p.code);
        const auto n = std::find_if(from.begin(), from.end(), [&](card* c) {
            return c->data.code == p.code && !placed.count(c) && !(why = bound(d, c, true));
        });
        if (n == from.end() && why) throw std::runtime_error(code + " " + why);
        if (n == from.end()) throw std::invalid_argument("no " + code + " left in the Main Deck and the places given, for " + name(p));
        const uint32_t type = (*n)->data.type;
        const bool field_zone = p.seq == 5, spell_trap = type & (TYPE_SPELL | TYPE_TRAP), field_spell = type & TYPE_FIELD;
        if ((p.loc == LOCATION_MZONE && !(type & TYPE_MONSTER)) || (p.loc == LOCATION_SZONE && (!spell_trap || field_spell != field_zone)))
            throw std::invalid_argument(code + " cannot be Set at " + name(p));
        placed.insert(*n);
        seats[i].second = *n;
        if ((*n)->current.location == LOCATION_DECK) seats.push_back({*n, nullptr});
    }
    // The cards that no place asked for go to the seats left in the Main Deck.
    size_t seat = places.size();
    for (card* c : there) if (placed.insert(c).second) seats[seat++].second = c;
    seats.erase(std::remove_if(seats.begin(), seats.end(), [](const auto& s) { return s.first == s.second; }), seats.end());
    return seats;
}

void card_reader_done_cb(void*, OCG_CardData*) {}

// A whole file, read through the stack: read() must not write into the duel's
// memory, whose pages may be read-only (server/rewind.h).
bool read_file(const std::string& path, std::string& out) {
    const int fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    char chunk[16384];
    for (;;) {
        const ssize_t n = read(fd, chunk, sizeof chunk);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { close(fd); return n == 0; }
        out.append(chunk, static_cast<size_t>(n));
    }
}

int script_reader_cb(void* payload, OCG_Duel duel, const char* name) {
    return static_cast<Session*>(payload)->read_script(duel, name);
}

void log_handler_cb(void*, const char* msg, int) {
    std::fprintf(stderr, "[ocgcore] %s\n", msg);
}

} // namespace

const std::vector<std::string>& default_script_dirs() {
    static const std::vector<std::string> DIRS = {
        "", "official", "pre-release", "pre-errata", "goat", "rush", "skill", "unofficial"
    };
    return DIRS;
}

const std::vector<std::string>& default_preload_scripts() {
    static const std::vector<std::string> FILES = { "constant.lua", "utility.lua" };
    return FILES;
}

const CardEntry* Session::card_of(uint32_t code) const {
    const CardEntry* e = cards_ ? cards_->find(code) : nullptr;
    return e && e->added && responder_.defaults_version < 2 ? nullptr : e;
}

uint32_t Session::alias_of(const CardEntry& e) const {
    return e.former_alias && responder_.defaults_version < 2 ? e.former_alias : e.alias;
}

void Session::read_card(uint32_t code, void* out_ptr) const {
    auto* out = static_cast<OCG_CardData*>(out_ptr);
    std::memset(out, 0, sizeof(*out));
    out->code = code;
    const CardEntry* e = card_of(code);
    if (!e) return;
    out->alias = alias_of(*e);
    // A null-terminated uint16_t array, read by the engine within this call.
    static thread_local uint16_t setcode_buf[5];
    if (!e->setcodes.empty()) {
        size_t n = 0;
        for (uint16_t s : e->setcodes) if (n < 4) setcode_buf[n++] = s;
        setcode_buf[n] = 0;
        out->setcodes = setcode_buf;
    } else {
        out->setcodes = nullptr;
    }
    out->type        = e->type;
    out->level       = e->pack_scales ? (((e->lscale & 0xFF) << 24) | ((e->rscale & 0xFF) << 16) | (e->level & 0xFFFF)) : e->level;
    out->attribute   = e->attribute;
    out->race        = e->race;
    out->attack      = e->attack;
    out->defense     = e->defense;
    out->lscale      = e->lscale;
    out->rscale      = e->rscale;
    out->link_marker = e->link_marker;
}

bool Session::load_script_file(void* duel, const std::string& file, const char* name) {
    const fs::path base(scripts_path_);
    for (auto& candidate : { file, file + ".lua" }) {
        for (const auto& sub : script_dirs_) {
            fs::path p = sub.empty() ? base / candidate : base / sub / candidate;
            std::string src;
            if (!read_file(p.string(), src)) continue;
            OCG_LoadScript(static_cast<OCG_Duel>(duel), src.c_str(), static_cast<uint32_t>(src.size()), name);
            return true;
        }
    }
    return false;
}

int Session::read_script(void* duel, const char* name) {
    if (scripts_path_.empty()) return 0;
    if (!script_overrides_.empty()) {
        unsigned code = 0;
        if (std::sscanf(name, "c%u", &code) == 1) {
            auto it = script_overrides_.find(code);
            if (it != script_overrides_.end() && load_script_file(duel, it->second, name)) return 1;
        }
    }
    if (load_script_file(duel, name, name)) return 1;
    // An alternate artwork has no script of its own: its original card's is
    // loaded under the requested name, so the effects bind to this code.
    unsigned code = 0;
    if (cards_ && std::sscanf(name, "c%u", &code) == 1) {
        const CardEntry* e = card_of(code);
        const uint32_t other = !e ? 0 : e->former_alias ? e->former_alias : e->alias;
        if (other && other != code) {
            if (load_script_file(duel, "c" + std::to_string(other) + ".lua", name)) return 1;
        }
        // The other way round: a card listed under a reprint code whose script
        // is under one of its artwork codes.
        if (const auto* arts = cards_->art_codes(code)) {
            for (uint32_t art : *arts)
                if (load_script_file(duel, "c" + std::to_string(art) + ".lua", name)) return 1;
        }
    }
    return 0;
}

void Session::preload_script(const char* name) {
    if (scripts_path_.empty() || !duel_) return;
    fs::path p = fs::path(scripts_path_) / name;
    std::ifstream f(p, std::ios::binary);
    if (!f.is_open()) return;
    std::string src((std::istreambuf_iterator<char>(f)), {});
    OCG_LoadScript(static_cast<OCG_Duel>(duel_), src.c_str(), static_cast<uint32_t>(src.size()), name);
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

Session::Session(const CardDatabase* cards, std::string scripts_path)
    : cards_(cards), scripts_path_(std::move(scripts_path)),
      script_dirs_(default_script_dirs()), preload_scripts_(default_preload_scripts()) {
    register_builtin_queries();
}

Session::~Session() { destroy(); }

void Session::reset_state() {
    pending_msg_ = 0;
    response_ready_ = false;
    pending_player_ = -1;
    pending_buf_.clear();
    activations_ = json::array();
    targets_ = json::array();
    negations_ = json::array();
    confirmed_ = json::array();
    options_ = json::array();
    messages_ = json::array();
    last_chaining_ = nullptr;
    activating_ = nullptr;
    activating_option_ = false;
    activation_queued_ = false;
    turn_count_ = 0;
    phase_ = 0;
    chain_ended_ = false;
    game_over_ = false;
    win_player_ = -1;
    win_reason_ = -1;
    script_overrides_.clear();
    effectyn_yeses_.clear();
    select_hint_[0] = select_hint_[1] = 0;
    prompt_hint_ = 0;
    engine_turn_player_ = -1;
    deck_codes_[0].clear();
    deck_codes_[1].clear();
}

void Session::destroy() {
    if (duel_) { OCG_DestroyDuel(static_cast<OCG_Duel>(duel_)); duel_ = nullptr; }
    reset_state();
}

void Session::start(const DuelSetup& setup) {
    destroy();

    // DUEL_PSEUDO_SHUFFLE: shuffles during the duel keep the Deck order.
    constexpr uint64_t PSEUDO_SHUFFLE = 0x10;
    const uint64_t rules = setup.flags_set ? setup.flags : static_cast<uint64_t>(DUEL_MODE_MR5);
    script_overrides_ = setup.script_overrides;

    OCG_DuelOptions opts{};
    for (int i = 0; i < 4; ++i) opts.seed[i] = setup.seed[i];
    opts.flags = (setup.pseudo_shuffle ? PSEUDO_SHUFFLE : 0) | rules |
                 (setup.attack_first_turn ? static_cast<uint64_t>(DUEL_ATTACK_FIRST_TURN) : 0);
    opts.team1 = { setup.players[0].lp, setup.players[0].starting_hand, setup.players[0].draw_per_turn };
    opts.team2 = { setup.players[1].lp, setup.players[1].starting_hand, setup.players[1].draw_per_turn };
    opts.cardReader = card_reader_cb;
    opts.payload1 = this;
    opts.scriptReader = script_reader_cb;
    opts.payload2 = this;
    opts.logHandler = log_handler_cb;
    opts.payload3 = nullptr;
    opts.cardReaderDone = card_reader_done_cb;
    opts.payload4 = nullptr;
    opts.enableUnsafeLibraries = 0;

    OCG_Duel duel = nullptr;
    int status = OCG_CreateDuel(&duel, &opts);
    if (status != OCG_DUEL_CREATION_SUCCESS) {
        script_overrides_.clear();
        throw std::runtime_error("OCG_CreateDuel failed, status=" + std::to_string(status));
    }
    duel_ = duel;

    for (const auto& file : preload_scripts_) preload_script(file.c_str());

    // Deck and Extra Deck cards enter face-down, as EDOPro's clients add them
    // (position 0 is neither face-up nor face-down, and scripts asking
    // IsFacedown() of an Extra Deck card would never pass).
    for (uint8_t team = 0; team < 2; ++team) {
        PlayerSetup p = setup.players[team];
        if (setup.shuffle_decks && p.main.size() > 1) {
            // SplitMix64 over the seed's words, one stream per player.
            uint64_t x = setup.seed[team] ^ setup.seed[2 + team];
            auto next = [&x]() {
                uint64_t z = (x += 0x9E3779B97F4A7C15ULL);
                z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
                z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
                return z ^ (z >> 31);
            };
            for (size_t i = p.main.size() - 1; i > 0; --i) std::swap(p.main[i], p.main[next() % (i + 1)]);
        }
        for (uint32_t code : p.main) deck_codes_[team].push_back(code);
        for (uint32_t code : p.extra) deck_codes_[team].push_back(code);
        int unknown = 0;
        // The engine draws from the back of the Main Deck list: added in
        // reverse, index 0 is drawn first.
        for (int i = static_cast<int>(p.main.size()) - 1; i >= 0; --i) {
            OCG_NewCardInfo ci{};
            ci.team = team; ci.duelist = 0;
            ci.code = p.main[static_cast<size_t>(i)];
            ci.con = team; ci.loc = LOCATION_DECK; ci.seq = 0; ci.pos = POS_FACEDOWN_DEFENSE;
            if (!card_of(ci.code)) ++unknown;
            OCG_DuelNewCard(duel, &ci);
        }
        if (unknown > 0)
            std::fprintf(stderr, "[ocgcore-bridge] player%d: %d Main Deck cards have no card data\n", (int)team, unknown);
        for (uint32_t code : p.extra) {
            OCG_NewCardInfo ci{};
            ci.team = team; ci.duelist = 0;
            ci.code = code;
            ci.con = team; ci.loc = LOCATION_EXTRA; ci.seq = 0; ci.pos = POS_FACEDOWN_DEFENSE;
            OCG_DuelNewCard(duel, &ci);
        }
    }
    add_board(setup.players[0], 0);
    add_board(setup.players[1], 1);
    if (!setup.puzzle_script.empty()) load_puzzle(setup.puzzle_script);

    OCG_StartDuel(duel);
    process();
}

// Cards placed on the board before the duel starts. Xyz materials have no
// OCG_* API: this is what the engine's own Debug.PreAddCard does for
// LOCATION_OVERLAY (a new card owned by the side, attached with xyz_add).
void Session::add_board(const PlayerSetup& p, uint8_t team) {
    auto* pduel = static_cast<duel*>(duel_);
    for (const auto& c : p.board) {
        OCG_NewCardInfo ci{};
        ci.team = team; ci.duelist = 0;
        ci.code = c.code;
        ci.con = team;
        ci.loc = c.loc;
        ci.seq = c.seq;
        ci.pos = c.pos;
        if (!ci.code || !ci.loc) continue;
        deck_codes_[team].push_back(ci.code);
        OCG_DuelNewCard(static_cast<OCG_Duel>(duel_), &ci);
        if (ci.loc != LOCATION_MZONE || c.materials.empty()) continue;
        card* xyz = pduel->game_field->get_field_card(team, LOCATION_MZONE, ci.seq);
        if (!xyz) {
            std::fprintf(stderr, "[ocgcore-bridge] player%d: no card in Monster Zone %u for materials\n", (int)team, ci.seq);
            continue;
        }
        for (uint32_t code : c.materials) {
            if (!code) continue;
            card* mat = pduel->new_card(code);
            mat->owner = team;
            xyz->xyz_add(mat);
            deck_codes_[team].push_back(code);
        }
    }
}

// A puzzle script: the file as given, else under the scripts directory. The
// cards it places replace deck_codes_ (what the announce default looks at first).
void Session::load_puzzle(const std::string& file) {
    fs::path p(file);
    std::ifstream f(p, std::ios::binary);
    if (!f.is_open() && !scripts_path_.empty()) { p = fs::path(scripts_path_) / file; f.open(p, std::ios::binary); }
    if (!f.is_open()) {
        destroy();
        throw std::runtime_error("puzzle script not found: " + file);
    }
    std::string src((std::istreambuf_iterator<char>(f)), {});
    const std::string name = p.filename().string();
    if (!OCG_LoadScript(static_cast<OCG_Duel>(duel_), src.c_str(), static_cast<uint32_t>(src.size()), name.c_str())) {
        destroy();
        throw std::runtime_error("puzzle script failed: " + file);
    }
    auto& field = *static_cast<duel*>(duel_)->game_field;
    for (uint8_t team = 0; team < 2; ++team) {
        deck_codes_[team].clear();
        const auto& pl = field.player[team];
        for (const card_vector* list : { &pl.list_main, &pl.list_extra, &pl.list_hand, &pl.list_mzone, &pl.list_szone,
                                         &pl.list_grave, &pl.list_remove })
            for (const card* c : *list) {
                if (!c) continue;
                deck_codes_[team].push_back(c->data.code);
                for (const card* m : c->xyz_materials) if (m) deck_codes_[team].push_back(m->data.code);
            }
    }
}

// ── Processing ───────────────────────────────────────────────────────────────

void Session::submit(const std::vector<uint8_t>& response) {
    if (!duel_) return;
    OCG_DuelSetResponse(static_cast<OCG_Duel>(duel_), response.data(), static_cast<uint32_t>(response.size()));
    response_ready_ = true;
}

// responder.applyLingering answers per process() call at most (a phase lists a
// handful; more means an effect that never leaves the list).
static constexpr int kMaxLingeringApplied = 64;

void Session::process() {
    if (!duel_) return;
    // A prompt nobody answered: running the engine would make it re-read the
    // previous (stale) response for this prompt.
    if (pending_msg_ != 0 && !response_ready_) return;
    response_ready_ = false;
    int applied = 0;
    for (;;) {
        int status = OCG_DuelProcess(static_cast<OCG_Duel>(duel_));
        uint32_t len = 0;
        const uint8_t* buf = static_cast<const uint8_t*>(OCG_DuelGetMessage(static_cast<OCG_Duel>(duel_), &len));
        if (buf && len >= 5) parse_messages(buf, len);
        if (status == OCG_DUEL_STATUS_END) break;
        if (status != OCG_DUEL_STATUS_AWAITING) continue;
        // responder.applyLingering: the game applies its own continuous effect
        // (the window comes back without it, or ends, as ygopro-core runs it).
        const int lingering = responder_.apply_lingering ? forced_lingering_index() : -1;
        if (lingering < 0) break;
        // A malformed effect that stays listed after it was applied: stop and
        // leave the window to the caller instead of looping.
        if (++applied > kMaxLingeringApplied) {
            std::fprintf(stderr, "[ocgcore-bridge] applyLingering: still a lingering entry after %d answers in one process(); left to the caller\n", kMaxLingeringApplied);
            break;
        }
        const auto response = encode_i32(lingering);
        OCG_DuelSetResponse(static_cast<OCG_Duel>(duel_), response.data(), static_cast<uint32_t>(response.size()));
    }
}

void Session::reseed(const std::array<uint64_t, 4>& seed) {
    if (duel_) static_cast<duel*>(duel_)->*member(DuelRandom{}) = RNG::Xoshiro256StarStar(seed);
}

void Session::check_deck_orders(const DeckOrders& orders) const {
    if (!duel_) throw std::runtime_error("no duel");
    const auto* pduel = static_cast<const duel*>(duel_);
    for (int p = 0; p < 2; ++p) {
        if (!orders[p]) continue;
        const std::string deck = "the Main Deck of player " + std::to_string(p);
        const size_t n = pduel->game_field->player[p].list_main.size();
        std::vector<bool> seen(n);
        bool valid = orders[p]->size() == n;
        for (size_t i = 0; valid && i < n; ++i) {
            const uint64_t seq = (*orders[p])[i];
            valid = seq < n && !seen[seq];
            if (valid) seen[seq] = true;
        }
        if (!valid) throw std::invalid_argument("the order of " + deck + " must name each seq from 0 to its size - 1 once (" + std::to_string(n) + " cards)");
        // A script stopped at a prompt (or at an answer not read yet) may count on
        // the order it has seen. Between scripts any effect could shuffle the Deck.
        if (!pduel->lua->coroutines.empty()) throw std::runtime_error(deck + " cannot be put in another order in the middle of an effect");
        json prompt = prompt_json();
        if (pending_msg_ == MSG_SELECT_IDLECMD) prompt.erase("spSummon"); // set_deck_orders updates it
        if (lists_deck_card(prompt, p)) throw std::runtime_error(deck + " cannot be put in another order: the pending prompt lists a card of it");
    }
}

// What field::shuffle does, with the order given.
void Session::set_deck_orders(const DeckOrders& orders) {
    check_deck_orders(orders);
    auto& field = *static_cast<duel*>(duel_)->game_field;
    for (uint8_t p = 0; p < 2; ++p) {
        if (!orders[p]) continue;
        auto& deck = field.player[p].list_main; // the top card is the last
        const card_vector before = deck;
        for (size_t i = 0; i < before.size(); ++i) deck[before.size() - 1 - i] = before[(*orders[p])[i]];
        field.reset_sequence(p, LOCATION_DECK);
        field.core.shuffle_deck_check[p] = false; // a shuffle still due is done
    }
    // Some monsters can be Special Summoned from the Deck in the Main Phase. The
    // engine keeps that list by card, so an answer means the same card as before;
    // the prompt says where each one is now.
    // [type][player][n u32][10 bytes each][n u32][code u32, ctrl u8, loc u8, seq u32 each]...
    if (pending_msg_ != MSG_SELECT_IDLECMD || game_over_) return;
    const auto& cards = field.core.spsummonable_cards;
    uint32_t n;
    uint8_t* at = pending_buf_.data() + 2;
    std::memcpy(&n, at, 4);
    at += 4 + 10 * static_cast<size_t>(n);
    std::memcpy(&n, at, 4);
    at += 4;
    if (n != cards.size()) return;
    for (const card* c : cards) {
        std::memcpy(at + 6, &c->current.sequence, 4);
        at += 10;
    }
}

void Session::check_places(const std::vector<PlaceCard>& places) const {
    if (!duel_) throw std::runtime_error("no duel");
    auto& d = *static_cast<duel*>(duel_);
    const bool open = pending_msg_ == MSG_SELECT_IDLECMD || pending_msg_ == MSG_SELECT_BATTLECMD || pending_msg_ == MSG_SELECT_CHAIN;
    if (!open || response_ready_ || game_over_ || !d.lua->coroutines.empty()) throw std::runtime_error("cards can change places at an idle, battle or chain prompt only, not in the middle of an effect");
    for (const auto& p : places) if (p.ctrl != 1 - pending_player_) throw std::runtime_error("the player who is asked now keeps the cards the prompt was made from");
    exchange(d, places);
}

void Session::set_places(const std::vector<PlaceCard>& places) {
    check_places(places);
    auto& d = *static_cast<duel*>(duel_);
    auto& field = *d.game_field;
    // What belongs to the place; the status bits below belong to the card.
    struct Place { card_state current, previous; card::summon_info summon; uint32_t status, fieldid, fieldid_r; uint16_t turnid; };
    constexpr uint32_t of_card = STATUS_DISABLED | STATUS_FORBIDDEN | STATUS_NO_LEVEL;
    const auto put = [](card_state& to, const card_state& from) {
        to.controler = from.controler; to.location = from.location; to.sequence = from.sequence; to.position = from.position; to.pzone = from.pzone;
        to.reason = from.reason; to.reason_card = from.reason_card; to.reason_player = from.reason_player; to.reason_effect = from.reason_effect;
    };
    const auto seats = exchange(d, places);
    std::vector<Place> at;
    for (const auto& [c, n] : seats) {
        at.push_back({c->current, c->previous, c->summon, c->status & ~of_card, c->fieldid, c->fieldid_r, c->turnid});
        c->enable_field_effect(false);
        c->cancel_field_effect();
    }
    for (size_t i = 0; i < seats.size(); ++i) {
        card* n = seats[i].second;
        const Place& p = at[i];
        put(n->current, p.current);
        put(n->previous, p.previous);
        n->summon = p.summon;
        n->status = (n->status & of_card) | (p.status & ~STATUS_EFFECT_ENABLED);
        n->fieldid = p.fieldid;
        n->fieldid_r = p.fieldid_r;
        n->turnid = p.turnid;
        (*cards_in(field, p.current.controler, p.current.location))[p.current.sequence] = n;
        n->apply_field_effect();
        n->enable_field_effect(p.status & STATUS_EFFECT_ENABLED); // Set cards wait until they are face-up
        n->reset(RESET_TODECK, RESET_EVENT); // uses counted and triggers noted, as for any card that moves
        for (auto it = field.core.delayed_quick.begin(); it != field.core.delayed_quick.end();)
            it = it->first->handler == n ? field.core.delayed_quick.erase(it) : std::next(it);
    }
    // "A card was drawn / Set", "this link will destroy it": that is about the place too.
    std::set<group*> groups;
    for (const auto* events : open_events(field.core)) for (const auto& ev : *events) if (ev.event_cards) groups.insert(ev.event_cards);
    for (const auto& ch : field.core.current_chain)
        for (const auto* infos : {&ch.opinfos, &ch.possibleopinfos})
            for (const auto& [category, info] : *infos) if (info.op_cards) groups.insert(info.op_cards);
    for (group* g : groups) {
        card_set now;
        for (card* c : g->container) {
            const auto seat = std::find_if(seats.begin(), seats.end(), [&](const auto& s) { return s.first == c; });
            now.insert(seat == seats.end() ? c : seat->second);
        }
        g->container = std::move(now);
    }
    field.adjust_grant_effect();
}

uint32_t Session::card_code_at(uint8_t ctrl, uint8_t loc, uint32_t seq) const {
    if (!duel_ || ctrl > 1) return 0;
    const auto* list = cards_in(*static_cast<duel*>(duel_)->game_field, ctrl, loc);
    if (!list || seq >= list->size() || !(*list)[seq]) return 0;
    return (*list)[seq]->data.code;
}

void Session::parse_messages(const uint8_t* buf, uint32_t len) {
    const uint8_t* p   = buf;
    const uint8_t* end = buf + len;
    while (p + 4 <= end) {
        uint32_t msg_size;
        std::memcpy(&msg_size, p, 4);
        p += 4;
        if (p + msg_size > end) break;
        // Filters run first; a dropped message is kept from the caller's
        // queues, but the tracking below still sees it.
        const bool visible = msg_size < 1 || filters_.empty() || !filter_drops(p, msg_size);
        if (msg_size >= 1 && record_messages_ && visible)
            messages_.push_back({{"msg", p[0]}, {"raw", to_hex(p, msg_size)}});
        if (msg_size >= 2) {
            uint8_t t = p[0];
            if (is_prompt_message(t)) {
                // The hint belongs to the prompt right after it. A select /
                // unselect loop hints once, so its later rounds keep the first
                // round's hint.
                const int pl = p[1] & 1;
                if (select_hint_[pl] || t != MSG_SELECT_UNSELECT_CARD || pending_msg_ != t) prompt_hint_ = select_hint_[pl];
                select_hint_[pl] = 0;
                pending_msg_    = t;
                pending_player_ = static_cast<int>(p[1]);
                pending_buf_.assign(p, p + msg_size);
            } else if (t == MSG_HINT && msg_size >= 11 && p[1] == HINT_SELECTMSG) {
                // [type][hint type u8][player u8][desc u64]
                std::memcpy(&select_hint_[p[2] & 1], p + 3, 8);
            } else if (t == MSG_HINT && msg_size >= 11 && p[1] == HINT_OPSELECTED) {
                // The option a player chose (Duel.SelectOption / SelectEffect: "Activate 1 of
                // these effects"), shown to the opponent. Kept when it is chosen while a link is
                // activated (its cost / target) and is not the link's own description
                // (Cost.HintSelectedEffect shows that one): the first such option per link.
                uint64_t option;
                std::memcpy(&option, p + 3, 8);
                if (!activating_.is_null() && !activating_option_ && std::to_string(option) != activating_.value("desc", std::string())) {
                    activating_option_ = true;
                    if (visible) {
                        if (activation_queued_ && !activations_.empty()) activations_.back()["option"] = std::to_string(option);
                        // A caller that never takes this queue keeps only the latest 64.
                        if (options_.size() >= 64) options_.erase(options_.begin());
                        options_.push_back({{"by", activating_}, {"player", p[2]}, {"option", std::to_string(option)}});
                    }
                }
            } else if (t == MSG_CHAINED) {
                activating_ = nullptr;
            } else if (t == MSG_NEW_TURN) {
                engine_turn_player_ = static_cast<int>(p[1]);
                effectyn_yeses_.clear();
                turn_count_++;
                phase_ = 0;
            } else if (t == MSG_NEW_PHASE && msg_size >= 3) {
                uint16_t phase;
                std::memcpy(&phase, p + 1, 2);
                phase_ = phase;
            } else if (t == MSG_CHAINING && msg_size >= 21) {
                // [type][code u32][card loc_info: ctrl u8, loc u8, seq u32, pos u32]
                // [triggering ctrl u8][triggering loc u8][triggering seq u32]
                // [effect description u64][chain size u32]
                uint32_t code, seq;
                std::memcpy(&code, p + 1, 4);
                std::memcpy(&seq, p + 17, 4);
                json entry = {{"code", code}, {"ctrl", p[15]}, {"loc", p[16]}, {"seq", seq},
                              {"turn", turn_count_}, {"phase", phase_}};
                if (msg_size >= 29) {
                    // The chain link's effect description, as the activation lists give it
                    // ("desc", a decimal string: a u64 does not fit a JavaScript number).
                    uint64_t desc;
                    std::memcpy(&desc, p + 21, 8);
                    entry["desc"] = std::to_string(desc);
                }
                activating_ = {{"code", code}, {"ctrl", p[15]}, {"loc", p[16]}, {"seq", seq}};
                if (entry.contains("desc")) activating_["desc"] = entry["desc"];
                activating_option_ = false;
                activation_queued_ = visible;
                if (visible && chain_ended_ && chain_start_snapshots_) entry["field"] = snapshot();
                chain_ended_ = false;
                last_chaining_ = {{"code", code}, {"ctrl", p[15]}, {"loc", p[16]}, {"seq", seq}};
                if (visible) activations_.push_back(std::move(entry));
            } else if ((t == MSG_CHAIN_NEGATED || t == MSG_CHAIN_DISABLED) && duel_) {
                // [type][chain count u8]: the link, from 1.
                const uint8_t link = p[1];
                auto& chain = static_cast<duel*>(duel_)->game_field->core.current_chain;
                json entry = {{"link", link}, {"kind", t == MSG_CHAIN_NEGATED ? "activation" : "effect"}};
                if (link >= 1 && link <= chain.size() && chain[link - 1].triggering_effect) {
                    const card* c = chain[link - 1].triggering_effect->get_handler();
                    entry["code"] = c->data.code;
                    entry["ctrl"] = c->current.controler;
                    entry["loc"] = c->current.location;
                    entry["seq"] = c->current.sequence;
                    if (visible) negations_.push_back(std::move(entry));
                }
            } else if (t == MSG_BECOME_TARGET && msg_size >= 5) {
                // [type][count u32] then per card loc_info [ctrl u8][loc u8][seq u32][pos u32]
                uint32_t count;
                std::memcpy(&count, p + 1, 4);
                json list = json::array();
                for (uint32_t i = 0; i < count && 5 + (i + 1) * 10 <= msg_size; i++) {
                    const uint8_t* c = p + 5 + i * 10;
                    uint32_t tseq;
                    std::memcpy(&tseq, c + 2, 4);
                    list.push_back({{"code", card_code_at(c[0], c[1], tseq)}, {"ctrl", c[0]}, {"loc", c[1]}, {"seq", tseq}});
                }
                // A link's targets always follow its own MSG_CHAINING.
                if (visible && !list.empty() && !last_chaining_.is_null())
                    targets_.push_back({{"by", last_chaining_}, {"player", last_chaining_["ctrl"]}, {"targets", std::move(list)}});
            } else if (t == MSG_CHAIN_END) {
                chain_ended_ = true;
            } else if (t == MSG_CONFIRM_CARDS && msg_size >= 6) {
                // [type][player u8][count u32] then per card [code u32][ctrl u8][loc u8][seq u32]
                uint32_t count;
                std::memcpy(&count, p + 2, 4);
                for (uint32_t i = 0; i < count && 6 + (i + 1) * 10 <= msg_size; i++) {
                    const uint8_t* c = p + 6 + i * 10;
                    uint32_t code, seq;
                    std::memcpy(&code, c, 4);
                    std::memcpy(&seq, c + 6, 4);
                    if (visible) confirmed_.push_back({{"code", code}, {"ctrl", c[4]}, {"loc", c[5]}, {"seq", seq}, {"to", p[1]}});
                }
            } else if (t == MSG_WIN && msg_size >= 3) {
                game_over_  = true;
                win_player_ = static_cast<int>(p[1]);
                win_reason_ = static_cast<int>(p[2]);
            }
        }
        p += msg_size;
    }
}

bool Session::filter_drops(const uint8_t* msg, uint32_t size) {
    const EngineMessage m{ msg[0], msg, size };
    // A copy: a filter may add or remove filters.
    const auto filters = filters_;
    for (const auto& [id, f] : filters)
        if (f && f(*this, m) == FilterResult::Drop) return true;
    return false;
}

int Session::add_message_filter(MessageFilter filter) {
    const int id = next_filter_id_++;
    filters_.emplace_back(id, std::move(filter));
    return id;
}

void Session::remove_message_filter(int id) {
    for (auto it = filters_.begin(); it != filters_.end(); ++it)
        if (it->first == id) { filters_.erase(it); return; }
}

static json drain(json& queue) {
    json out = std::move(queue);
    queue = json::array();
    return out;
}

json Session::take_activations() {
    activation_queued_ = false;
    return drain(activations_);
}
json Session::take_targets() { return drain(targets_); }
json Session::take_negations() { return drain(negations_); }
json Session::take_confirmed() { return drain(confirmed_); }
json Session::take_options() { return drain(options_); }
json Session::take_messages() { return drain(messages_); }

} // namespace ocgbridge
