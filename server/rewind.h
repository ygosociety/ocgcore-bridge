// SPDX-License-Identifier: AGPL-3.0-or-later
// Many copies of a duel in one process, for search. A fork costs a new process
// and a page fault for every page it writes; a short line writes a few hundred
// pages, so putting those back in place is about ten times cheaper.
//
// The duel's memory (core/include/ocgbridge/heap.h) is made read-only. The
// first write to a page faults: its content is kept and the page is writable
// from then on. A saved state is the content of the pages written so far,
// unchanged ones shared between states; loading it copies back what differs.
// A page not written for many loads is made read-only again, so that loading
// need not look at it.
//
// The caller's own data must live outside the duel's memory, and nothing
// allocated in it may be alive across save() and load(). System calls must not
// write into it (a read-only page makes them fail).
#pragma once

namespace ocgbridge::server {

struct SavedState;

class Rewinder {
public:
    // Starts watching the duel's memory. False when the system refuses: nothing
    // is watched then, and the process goes on as before.
    bool start();
    // The memory as it is now. One reference, the caller's.
    SavedState* save();
    void load(SavedState* s);
    static SavedState* retain(SavedState* s);
    static void drop(SavedState* s);

private:
    // Memory writes of every kind into the watched pages, checked, then undone: start() refuses when they fail.
    bool self_test();
};

} // namespace ocgbridge::server
