// SPDX-License-Identifier: AGPL-3.0-or-later
#include "ocgbridge/heap.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include <sys/mman.h>
#include <unistd.h>

namespace ocgbridge::heap {

namespace {

// Block sizes: multiples of 16 up to 1024, then four steps per doubling. A
// block is an 8-byte header (its class) and the user's bytes, 16-aligned.
// Free blocks of a class form a list, last in first out.
constexpr size_t kHeader = 8;
constexpr size_t kSmall = 64;
constexpr size_t kClasses = kSmall + 4 * 21; // up to 2 GB

// Lives at the start of the range: a rewind puts it back with the blocks.
struct State {
    char* top;
    void* free_list[kClasses];
};

State* state = nullptr;
char* range_end = nullptr;
bool sealed = false;
bool overflowed = false;

size_t class_of(size_t block) {
    if (block <= kSmall * 16) return (block + 15) / 16 - 1;
    const int bits = 63 - __builtin_clzll(static_cast<unsigned long long>(block - 1)); // 2^bits < block <= 2^(bits+1)
    const size_t step = size_t{1} << (bits - 2);
    const size_t quarter = (block - (size_t{1} << bits) + step - 1) / step; // 1..4
    return kSmall + 4 * static_cast<size_t>(bits - 10) + quarter - 1;
}

size_t size_of(size_t cls) {
    if (cls < kSmall) return (cls + 1) * 16;
    const size_t bits = 10 + (cls - kSmall) / 4;
    return (size_t{1} << bits) + ((cls - kSmall) % 4 + 1) * (size_t{1} << (bits - 2));
}

uint64_t& header(void* p) { return *reinterpret_cast<uint64_t*>(static_cast<char*>(p) - kHeader); }

bool inside(const void* p) {
    return state && p >= static_cast<const void*>(state) && p < static_cast<const void*>(range_end);
}

} // namespace

bool open(size_t bytes) {
    if (state) return true;
    void* m = mmap(nullptr, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON | MAP_NORESERVE, -1, 0);
    if (m == MAP_FAILED) return false;
    state = static_cast<State*>(m);
    range_end = static_cast<char*>(m) + bytes;
    // The first header ends at a 16-aligned address.
    state->top = static_cast<char*>(m) + ((sizeof(State) + kHeader + 15) & ~size_t{15}) - kHeader;
    return true;
}

char* begin() { return reinterpret_cast<char*>(state); }
char* end() { return range_end; }
char* top() { return state ? state->top : nullptr; }
bool seal() { return sealed = !overflowed; }
void unseal() { sealed = false; }

void* allocate(size_t size) {
    if (!state) return std::malloc(size ? size : 1);
    if (size < static_cast<size_t>(range_end - begin())) {
        const size_t cls = class_of(size + kHeader);
        if (void* p = state->free_list[cls]) {
            std::memcpy(&state->free_list[cls], p, sizeof(void*));
            return p;
        }
        const size_t block = size_of(cls);
        if (block <= static_cast<size_t>(range_end - state->top)) {
            void* p = state->top + kHeader;
            state->top += block;
            header(p) = cls;
            return p;
        }
    }
    if (sealed) {
        std::fprintf(stderr, "[ocgcore-bridge] the duel's memory range is full\n");
        _exit(3);
    }
    overflowed = true;
    return std::malloc(size ? size : 1);
}

void release(void* p) {
    if (!p) return;
    if (!inside(p)) { std::free(p); return; }
    void*& head = state->free_list[header(p)];
    std::memcpy(p, &head, sizeof(void*));
    head = p;
}

void* reallocate(void* p, size_t size) {
    if (!p) return allocate(size);
    if (!inside(p)) return std::realloc(p, size ? size : 1);
    const size_t cls = header(p);
    const size_t have = size_of(cls) - kHeader;
    if (size <= have && class_of(size + kHeader) == cls) return p;
    void* q = allocate(size);
    if (!q) return size <= have ? p : nullptr;
    std::memcpy(q, p, size < have ? size : have);
    release(p);
    return q;
}

} // namespace ocgbridge::heap

// Lua's own allocator (lauxlib.c) calls these instead of realloc / free (CMakeLists.txt).
void* ocgbridge_lua_realloc(void* p, size_t size) { return ocgbridge::heap::reallocate(p, size); }
void ocgbridge_lua_free(void* p) { ocgbridge::heap::release(p); }
