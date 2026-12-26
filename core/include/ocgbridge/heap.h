// SPDX-License-Identifier: AGPL-3.0-or-later
// One fixed range of memory for everything the duel allocates (the engine, its
// Lua states, the session), so that a server can put a duel back to an earlier
// moment by copying pages (server/rewind.h). Closed (the default), every call
// goes to malloc / free: a program that links libocgbridge alone keeps the
// system's allocator. Single-threaded, like a duel.
#pragma once
#include <cstddef>

namespace ocgbridge::heap {

// Reserves the range (address space, not memory). False: not available, malloc stays.
bool open(size_t bytes);
void* allocate(size_t size);
void* reallocate(void* p, size_t size);
void release(void* p);

// The range, for the rewinder. Empty when closed.
char* begin();
char* end();
// Nothing at or above it was ever used: it is still zero.
char* top();
// From now on a full range ends the process instead of falling back to malloc.
// False, and nothing changes, when an earlier allocation already did: the range is not the whole duel.
bool seal();
void unseal();

} // namespace ocgbridge::heap
