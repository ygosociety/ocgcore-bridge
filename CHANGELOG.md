# Changelog

All notable changes. Versions follow [semver](https://semver.org); 0.x until protocol v1 is settled.

## 0.1.10

### Fixed
- Cards of a JSON card list that the engine knows by another number of the same card, one the list does not
  have (101 cards of a list of December 2026, by their numbers from before the release) or has only
  as an artwork (17, Monster Reborn, Harpie's Feather Duster and Mystic Tomato among them). That number
  now has the card's data. With `defaultsVersion: 2`:
  - such a card is in its archetype. It was in none, so its own effects and those of other cards that ask
    for the archetype passed it by (77 cards);
  - it can be declared by `announceCard`, by that number (`query` `card` gives it as `alias`), and all its
    numbers, its other artworks too, are the declared card;
  - a card whose number from before the release is always treated as another card is treated so as well
    (Marincess Blue Crystal Heart, Salamangreat Shrine).

  Without it, or with 1, a duel knows the cards as before, so a duel recorded with an older version plays
  again as it was. A duel recorded by 0.1.9 with 2 can go another way when it has one of these cards.
- `query` `card` answers by the `defaultsVersion` of the duel, and before any `init` as with 1.
- A card database loaded after the list replaces such an entry with its own.
- With `defaultsVersion: 2` the default answer to `announceCard` is taken from the open cards only, else it is
  the lowest of all known cards that fits. 0.1.9 took the player's own cards at the start as well. A duel
  recorded by 0.1.9 with 2 in which that default was given can go another way.

### Added
- C++: `CardEntry::added` and `CardEntry::former_alias`.
- Golden scenario `otherNumbers`.

## 0.1.9

### Added
- `init.responder.defaultsVersion: 2`: default answers that do not depend on the order of a Deck or on
  cards the player has not seen. Without it (or with 1) every answer is the one of 0.1.8, so a duel
  recorded with an older version plays again as it was, except where the fixes below apply. Store the
  number with the duel. With 2:
  - `announceCard`: the lowest code that fits among the player's own cards at the start and the cards
    open to both players, else among all known cards; the prompt stays open when no card fits;
  - `card`, `unselectCard`, `tribute` and `sum`: cards in a Deck, an Extra Deck or the player's own hand
    are taken by code, not by where they lie;
  - `sortCard`: cards of a Deck are put in the order of their codes;
  - an answer to `announceCard` that does not fit the filter, or is no known card, is an
    `illegal_answer`, and the prompt stays open.
- `hello` has `defaultsVersion`, the highest one the server knows.
- Query `declarable { codes }`: which of these codes the pending `announceCard` prompt takes.
- C++: `ResponderConfig::defaults_version`, `Session::encode`, `Session::declarable`.
- Golden scenarios `declareName`, `declarable` and `defaultOrder`.
- CMake option `OCGBRIDGE_PATCH_CORE` (on): builds ygopro-core with the fixes in `patches/ygopro-core`,
  also when it comes from a folder of your own. The source itself is not changed. A fix that does not
  fit it stops the configure.
- Golden scenarios `lentEffects` and `lentEffectsDuel`.

### Fixed
- A duel could end, and the bridge with it, when effects given until the End Phase ran out: after an
  extra Pendulum Summon from Solfachord Happiness, Zefraath, Soul Pendulum, Extra Pendulum, Moissa
  Knight, the Comet General or D/D/D Sky King Zeus Ragnarok, now and then. The same
  at the end of a chain, when a card is turned face-down or gets another card's effects, and when an
  activation or a summon is negated; no official card is known to get there.
- Effects a card copied from another one could stay on it after they should have ended, now and then, when
  it was turned face-down or left the field.

## 0.1.8

### Added
- `fork { seed, decks }`: the fork's random numbers start from another seed, and its Main Decks are in
  another order. The reply's `applied` lists the options used. C++: `Session::reseed`,
  `Session::check_deck_orders`, `Session::set_deck_orders`.
- `fork { cards }`: other cards in the hand and the Set cards of the player who is not asked now, by an
  exchange with that player's Main Deck. C++: `PlaceCard`, `Session::check_places`, `Session::set_places`.
- `orderDecks { decks }`: the Main Decks of the duel itself (or of a session) in another order, for a
  shuffle done outside the engine. No random number is used.
- Client: `fork({ seed, decks, cards })`; it throws when the bridge is too old to know them.
  `orderDecks(decks)`.
- Golden scenarios `forkDecks`, `forkDecksPlay`, `forkDecksPrompts`, `forkDecksRewind`, `forkSeed`,
  `forkBadOptions`, `forkCards`, `forkCardsEffects`, `forkCardsPlay`,
  `forkCardsRefused`, `forkCardsWindows`, `orderDecks`, `orderDecksPlay` and `orderDecksRefused`.

### Fixed
- `fork` with a value of the wrong type (`detach: "x"`) left two file descriptors open.

## 0.1.7

### Added
- `fork { detach: true, rewind: true }`: the detached forks of this fork are saved states of one
  process instead of processes, for searches with many short lines. The replies are the same.
- `OCGBRIDGE_REWIND=0` and `OCGBRIDGE_HEAP=0` in the environment turn off `rewind`, or the new
  memory allocator (and `rewind` with it).
- Golden scenarios `rewind`, `rewindScripts` and `rewindRefused`.
- A rewind process tests itself before its first reply: string-function writes of many sizes across
  page borders into the watched memory, compared with plain memory, then undone. If that fails or
  the process dies, the parent goes on with ordinary detached forks and says so on stderr (as when
  the system refuses `rewind`). A fault reported on a page that is already writable opens the next
  page when that one is still closed (a store that crosses a border) instead of ending the process
  silently; a fault that stays unexplained now says its address.

### Changed
- `ocgcore-bridge` keeps the duel, its Lua states and the session in one memory range with its own
  allocator (`ocgbridge/heap.h`). Programs that link `libocgbridge` alone keep the system's.
- `--cards-json`: the list is parsed in a short-lived process, so the parser's memory is not kept
  (39 MB to 5 MB at rest with a list of 14,000 cards) nor copied into forks.
  C++: `CardDatabase::load_ygoprodeck_json_apart`.

## 0.1.6

### Fixed
- `--cards-json`: a Pendulum Monster's scales are read from `scale` (the list has no `lscale` /
  `rscale`, so every scale was 0 and no Pendulum Summon was possible). The scales are no longer
  packed into the Level the engine gets: with a scale above 0 the Level was wrong.
- `--cards-json`: tokens the list has without stats take the supplement's; Traps and Spells that
  become monsters have their ATK, DEF, Level, Type and Attribute; monsters whose original Level or
  Rank is "always treated as" another have that one; `TYPE_SPSUMMON` and a few missing sub-types
  are set; a `?` ATK / DEF is -2, as in BabelCDB.
- `--cards-json`: a card with a null `attribute` (or another null string) is no longer dropped,
  nor is one whose `scale`, `lscale` or `rscale` is a string: `"4"` is read, other text is ignored.
- `--cards-json`: a card BabelCDB files under no archetype no longer gets one from the archetype
  name in the list.

### Changed
- `data/setcodes.json` has empty setcode lists (no archetype) and the new tables `stats` and
  `typeBits`, from BabelCDB `0b188c0`; its setcodes, aliases and tokens are the ones of 0.1.5.
  `tools/gen_setcodes.py` writes them, and `--keep` keeps an earlier file's entries.
- C++: `CardEntry::pack_scales` is false by default.

### Added
- `snapshot`: a card in `mzone` or `szone` carries `owner`, the player whose card it is, whoever
  controls it (an activation's `field` too). Two equal cards of different owners that change places
  could not be told apart. Face-down cards have it as well, as they have their real `code`.
- Golden scenarios `pendulumCardList` (a Pendulum Summon with a YGOPRODeck-style list, Levels
  checked) and `trapMonsterCardList`.

## 0.1.5

### Added
- `activations` entries carry `desc`: the effect description `MSG_CHAINING` reports for the chain
  link (a decimal string, like an activation list entry's `desc`), so a caller can tell which of a
  card's effects was activated (two effects of one face-up Continuous Trap, a hand and a GY effect).
- `state.chain` and a prompt context's `chain` links carry `desc` too (the link's effect).
- The option an activation chose ("Activate 1 of these effects": `Duel.SelectOption` /
  `SelectEffect` in its cost or target, reported by `HINT_OPSELECTED`): `option` on its
  `activations` entry while that is still queued, and a new `options` queue
  (`{ by, player, option }`) that keeps it when the entry was taken first. The link's own
  description (`Cost.HintSelectedEffect`) is not an option. Choices made while the link resolves
  are not reported.
- Golden scenarios `chainingDesc` (Mind Shuffle: both effects, a Set card activation) and
  `chainingOption` (Vidolium's Pendulum Effect, each option).

## 0.1.4

### Added
- `chain` prompts carry `lingering`: per activatable entry, true when it is not an activation but
  a phase's continuous effect (an `EVENT_PHASE` continuous effect, e.g. the End Phase shuffle a
  resolved Mulcharmy effect leaves for the turn). ygopro-core lists those with the activations of
  the phase's window so their player can order them, and makes the window forced.
- `init.responder.applyLingering` (default false): such a forced window is answered with its
  first `lingering` entry (the engine's list order, i.e. registration order) while processing, so
  the game applies the effect itself and the caller never sees the window as a decision; the
  window comes back for the caller with whatever else was in it. At most 64 such answers per
  processing step (logged, then the window is left to the caller).

## 0.1.3

### Changed
- `data/setcodes.json` keeps the aliases and setcodes of cards 20477370, 42651293,
  47095439 and 81611932 that the 0.1.2 regeneration dropped, next to the 0.1.2 additions (30933452,
  65276253).

## 0.1.2

### Changed
- `data/setcodes.json` regenerated from BabelCDB `65c599c`. `tools/gen_setcodes.py` now also matches a
  `cards.json` card by name to a database row that is itself an alias (a pre-release card with its own
  script), so Marincess Blue Crystal Heart (30933452) and B.L.A.C.K. Parfait (65276253) get their
  aliases and setcodes.

## 0.1.1

### Added
- `batch`: several requests in one round trip, run in order as if sent one by one, with `if`
  conditions on the previous request's status.
- `fork` with `detach: true`: a copy of a fork that the main process talks to directly (its socket
  is passed up with the reply). It outlives the fork it was made from, and its requests skip the
  forks in between.
- `hello` reports the process id.

### Changed
- A fork's reply lines pass through its parent unparsed.
- A destroyed fork is reaped without waiting for it.

## 0.1.0

The first release.

### Added
- `core/`: `libocgbridge`, a C++17 library over ygopro-core: duel sessions (decks, a board placed
  before the duel, EDOPro-style puzzle scripts, seed, LP, rules presets and flags, script
  overrides, configurable script directories), card data from BabelCDB `.cdb` databases (SQLite)
  and YGOPRODeck-style JSON lists, every prompt decoded to JSON, typed answers with the engine's
  own checks, an auto-responder with caller hints, field snapshots, a player's view of the duel,
  event queues, and a decoding of the common engine messages.
- Extension points ([docs/extending.md](docs/extending.md)): an ask hook for any prompt kind,
  holds, manual prompt kinds and replacement default answers, message filters (observe or drop
  engine messages), named queries.
- `server/`: `ocgcore-bridge`, protocol v1 over stdin/stdout ([docs/protocol.md](docs/protocol.md)),
  with forked sessions (copies of a running duel), nested forks, event subscriptions and queries;
  also a library (`ocgbridge_server`) for servers with C++ extensions of their own.
- `client-ts/`: the `ocgcore-bridge` npm package (Node.js 18+).
- `examples/`: a random duel between two `.ydk` deck lists, a puzzle in both formats, a fork-based
  search, a server with C++ extensions.
- Tests: unit tests (ctest), golden protocol transcripts on pinned CardScripts / BabelCDB commits,
  client tests against the real binary, a check that the tree stays product-neutral; CI on
  ubuntu-latest.
- [docs/compat-mapping.md](docs/compat-mapping.md): porting a direct ygopro-core integration.
