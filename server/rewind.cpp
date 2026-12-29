// SPDX-License-Identifier: AGPL-3.0-or-later
#include "rewind.h"

#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <new>

#include <sys/mman.h>
#include <unistd.h>

#include "ocgbridge/heap.h"

// The whole program allocates from the duel's memory once it is open: the
// engine and the JSON library use plain new. (Over-aligned new stays the
// system's; the engine has none.)
void* operator new(std::size_t n) {
    if (void* p = ocgbridge::heap::allocate(n)) return p;
    throw std::bad_alloc();
}
void* operator new[](std::size_t n) { return operator new(n); }
void* operator new(std::size_t n, const std::nothrow_t&) noexcept { return ocgbridge::heap::allocate(n); }
void* operator new[](std::size_t n, const std::nothrow_t&) noexcept { return ocgbridge::heap::allocate(n); }
void operator delete(void* p) noexcept { ocgbridge::heap::release(p); }
void operator delete[](void* p) noexcept { ocgbridge::heap::release(p); }
void operator delete(void* p, std::size_t) noexcept { ocgbridge::heap::release(p); }
void operator delete[](void* p, std::size_t) noexcept { ocgbridge::heap::release(p); }
void operator delete(void* p, const std::nothrow_t&) noexcept { ocgbridge::heap::release(p); }
void operator delete[](void* p, const std::nothrow_t&) noexcept { ocgbridge::heap::release(p); }

namespace ocgbridge::server {

namespace { struct Page; }

struct SavedState {
    uint32_t refs;
    size_t count;  // known pages at that moment; one first written later had its original content
    Page** pages;  // null: the original content
    SavedState *next, *previous;
};

namespace {

[[noreturn]] void die(const char* why) {
    const ssize_t n = write(STDERR_FILENO, why, std::strlen(why));
    (void)n;
    _exit(3);
}

template <class T> T* grow(T* p, size_t n) {
    T* q = static_cast<T*>(std::realloc(p, n * sizeof(T)));
    if (!q) die("[ocgcore-bridge] rewind: out of memory\n");
    return q;
}

// A page's content, shared by the states that have it. The bytes follow.
struct Page {
    uint32_t refs;
    Page* next_free;
    char* bytes;
};

// A page that was written at least once.
struct Known {
    Page* content;    // last saved or loaded (null: the original); what a page that is not writable holds
    uint32_t number;
    uint16_t quiet;   // loads in a row that found it unchanged
    bool writable;
};

// A writable page is compared and copied at every load; a write to one that is
// not costs a fault, about as much as this many comparisons.
constexpr uint16_t kQuietLoads = 32;

size_t page_size = 0;
char* watched = nullptr;
size_t watched_size = 0;
size_t unused = 0;            // the first page never used at the start: it and those above were zero
char* original = nullptr;     // the same range, elsewhere: a known page's first content
// A long line can write far more than the others. Beyond this, what no saved
// state needs is given back.
constexpr size_t kSpareBytes = size_t{32} << 20;

// Reserved for every page up front: the fault handler never allocates.
uint32_t* known_as = nullptr; // by page number: its index in known, plus one
Known* known = nullptr;
volatile size_t known_count = 0;
Page* free_pages = nullptr;
size_t free_count = 0;
SavedState* saved_states = nullptr; // all of them

char* memory_of(const Known& k) { return watched + k.number * page_size; }
const char* bytes_of(const Known& k, const Page* p) { return p ? p->bytes : original + k.number * page_size; }

void set_writable(Known& k, bool on) {
    if (mprotect(memory_of(k), page_size, on ? PROT_READ | PROT_WRITE : PROT_READ) != 0) die("[ocgcore-bridge] rewind: mprotect failed\n");
    k.writable = on;
    k.quiet = 0;
}

// Makes page n writable, keeping what it held. Not for a page that is already writable.
void open_page(size_t n) {
    if (!known_as[n]) {
        if (n < unused) std::memcpy(original + n * page_size, watched + n * page_size, page_size);
        known[known_count] = {nullptr, static_cast<uint32_t>(n), 0, false};
        known_count = known_count + 1;
        known_as[n] = static_cast<uint32_t>(known_count);
    }
    set_writable(known[known_as[n] - 1], true);
}

bool is_writable(size_t n) { return known_as[n] && known[known_as[n] - 1].writable; }

// A line on stderr without stdio: the handler may run anywhere.
void say_fault(const char* what, const char* at) {
    char m[160];
    size_t l = 0;
    const auto put = [&](const char* t) { while (*t && l + 1 < sizeof m) m[l++] = *t++; };
    put("[ocgcore-bridge] rewind: "); put(what); put(" at 0x");
    for (int shift = static_cast<int>(sizeof(uintptr_t) * 8) - 4; shift >= 0; shift -= 4) m[l++] = "0123456789abcdef"[(reinterpret_cast<uintptr_t>(at) >> shift) & 15];
    m[l++] = '\n';
    const ssize_t w = write(STDERR_FILENO, m, l);
    (void)w;
}

void on_fault(int sig, siginfo_t* info, void*) {
    char* at = static_cast<char*>(info->si_addr);
    const size_t n = at >= watched && at < watched + watched_size ? static_cast<size_t>(at - watched) / page_size : SIZE_MAX;
    if (n != SIZE_MAX && !is_writable(n)) { open_page(n); return; }
    // The fault address is on a page that is open already (or outside the duel's memory). A store that
    // crosses into the next page may be reported on the first: open the next page if it is still
    // closed and run the store again. A store that really is wrong ends here, with its address said.
    if (n != SIZE_MAX && (n + 1) * page_size < watched_size && !is_writable(n + 1)) { open_page(n + 1); return; }
    say_fault(n == SIZE_MAX ? "fault outside the duel's memory" : "fault on a page already writable", at);
    // Not ours: the default action, when the write runs again.
    std::signal(sig, SIG_DFL);
}

Page* new_page() {
    if (!free_pages) {
        constexpr size_t kBatch = 64;
        char* bytes = static_cast<char*>(mmap(nullptr, kBatch * page_size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0));
        if (bytes == MAP_FAILED) die("[ocgcore-bridge] rewind: out of memory\n");
        Page* pages = grow<Page>(nullptr, kBatch);
        for (size_t i = 0; i < kBatch; ++i) {
            pages[i] = {0, free_pages, bytes + i * page_size};
            free_pages = &pages[i];
        }
        free_count += kBatch;
    }
    Page* p = free_pages;
    free_pages = p->next_free;
    free_count--;
    p->refs = 1;
    return p;
}

void unref(Page* p) {
    if (!p || --p->refs) return;
    p->next_free = free_pages;
    free_pages = p;
    if (++free_count * page_size > kSpareBytes) madvise(p->bytes, page_size, MADV_DONTNEED);
}

// Fresh zero pages in place of what is there.
void clear(char* at, size_t bytes, int access) {
    if (mmap(at, bytes, access, MAP_PRIVATE | MAP_ANON | MAP_NORESERVE | MAP_FIXED, -1, 0) == MAP_FAILED)
        die("[ocgcore-bridge] rewind: mmap failed\n");
}

// Forgets the known pages from index `first` on, which hold their original
// content and are in no saved state: they are watched again as at the start.
void forget(size_t first) {
    for (size_t i = first; i < known_count;) {
        const size_t from = known[i].number;
        size_t n = 0; // neighbours, in the order they were written
        for (; i < known_count && known[i].number == from + n && (from + n < unused) == (from < unused); ++i, ++n) known_as[from + n] = 0;
        char* at = watched + from * page_size;
        if (from >= unused) { clear(at, n * page_size, PROT_READ); continue; }
        if (mprotect(at, n * page_size, PROT_READ) != 0) die("[ocgcore-bridge] rewind: mprotect failed\n");
        clear(original + from * page_size, n * page_size, PROT_READ | PROT_WRITE);
    }
    known_count = first;
}

void* reserve(size_t bytes) {
    void* m = mmap(nullptr, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON | MAP_NORESERVE, -1, 0);
    return m == MAP_FAILED ? nullptr : m;
}

} // namespace

// The libc string functions write into protected pages like any code, and the CPU's vector stores
// cross page borders: a system where such a store is not retried after the handler (an emulator,
// a library built for another CPU) must not get a rewind process. Writes of every size and offset
// around page borders into a fresh block, the first write to each page being the one that crosses
// into it, compared with the same writes into plain memory; then the memory is put back as it was.
// A process that dies here is the same refusal for its parent (do_fork answers with an ordinary fork).
bool Rewinder::self_test() {
    const char* const forced = std::getenv("OCGBRIDGE_REWIND_SELFTEST"); // for the tests
    if (forced && std::strcmp(forced, "crash") == 0) std::abort();
    constexpr size_t kPages = 8;
    const size_t len = kPages * page_size;
    char* const ref = static_cast<char*>(reserve(len));
    if (!ref) return false;
    SavedState* const before = save();
    char* const block = static_cast<char*>(::operator new(len + page_size, std::nothrow));
    bool same = block != nullptr;
    if (same) {
        char* const buf = block + (page_size - reinterpret_cast<uintptr_t>(block) % page_size) % page_size; // on a page border
        std::memcpy(ref, buf, len); // both start equal; a read leaves the pages closed
        // after each write, as a later one may cover it
        const auto both = [&](auto&& op) { op(buf); op(ref); same = same && std::memcmp(buf, ref, len) == 0; };
        // a page at a time, each first write starting below the border
        for (size_t i = 1; i < kPages; ++i) {
            for (const size_t before_border : {size_t{1}, size_t{7}, size_t{16}, size_t{31}, size_t{33}, size_t{64}, size_t{129}}) {
                const size_t from = i * page_size - before_border;
                both([&](char* b) { std::memset(b + from, static_cast<int>(i * 16 + before_border), before_border + 40); });
            }
        }
        both([](char* b) { std::memset(b, 0xA5, 1); });
        for (size_t off = 0; off < 300; off += 7) {
            both([&](char* b) {
                std::memcpy(b + 2 * page_size - 150 + off, b + page_size + off, 200 + off);
                std::memmove(b + 3 * page_size - 100, b + 3 * page_size - 60 + off, 180);
                std::memmove(b + 4 * page_size - 20 + off, b + 4 * page_size - 100, 240);
                std::strcpy(b + 5 * page_size - 10 + off % 5, "abcdefghijklmnopqrstuvwxyz0123456789 abcdefghijklmnopqrstuvwxyz");
            });
        }
        if (forced && std::strcmp(forced, "fail") == 0) buf[3 * page_size] ^= 1; // one wrong bit is found
        same = same && std::memcmp(buf, ref, len) == 0;
        both([&](char* b) { std::memset(b, 0x5A, len); }); // all pages in one call
        ::operator delete(block);
    }
    load(before); // the duel's memory as it was, the allocator's state included
    drop(before);
    forget(0);
    munmap(ref, len);
    return same;
}

bool Rewinder::start() {
    page_size = static_cast<size_t>(sysconf(_SC_PAGESIZE));
    watched = heap::begin();
    watched_size = static_cast<size_t>(heap::end() - heap::begin());
    if (!watched || watched_size % page_size) return false;
    const size_t pages = watched_size / page_size;
    unused = (static_cast<size_t>(heap::top() - watched) + page_size - 1) / page_size;
    original = static_cast<char*>(reserve(watched_size));
    known_as = static_cast<uint32_t*>(reserve(pages * sizeof *known_as));
    known = static_cast<Known*>(reserve(pages * sizeof *known));
    struct sigaction segv{}, bus{};
    bool handled = false;
    const auto refused = [&] {
        if (handled) { sigaction(SIGSEGV, &segv, nullptr); sigaction(SIGBUS, &bus, nullptr); }
        if (original) munmap(original, watched_size);
        if (known_as) munmap(known_as, pages * sizeof *known_as);
        if (known) munmap(known, pages * sizeof *known);
        heap::unseal();
        return false;
    };
    if (!original || !known_as || !known) return refused();
    struct sigaction sa{};
    sa.sa_sigaction = on_fault;
    sa.sa_flags = SA_SIGINFO;
    // A write to a read-only page: SIGSEGV on Linux, SIGBUS on macOS.
    if (sigaction(SIGSEGV, nullptr, &segv) != 0 || sigaction(SIGBUS, nullptr, &bus) != 0) return refused();
    handled = true;
    if (sigaction(SIGSEGV, &sa, nullptr) != 0 || sigaction(SIGBUS, &sa, nullptr) != 0 || !heap::seal()) return refused();
    if (mprotect(watched, watched_size, PROT_READ) != 0) {
        if (mprotect(watched, watched_size, PROT_READ | PROT_WRITE) != 0) die("[ocgcore-bridge] rewind: mprotect failed\n");
        return refused();
    }
    if (!self_test()) {
        if (mprotect(watched, watched_size, PROT_READ | PROT_WRITE) != 0) die("[ocgcore-bridge] rewind: mprotect failed\n");
        known_count = 0;
        return refused();
    }
    return true;
}

SavedState* Rewinder::save() {
    SavedState* s = grow<SavedState>(nullptr, 1);
    const size_t n = known_count;
    *s = {1, n, grow<Page*>(nullptr, n ? n : 1), saved_states, nullptr};
    if (saved_states) saved_states->previous = s;
    saved_states = s;
    for (size_t i = 0; i < n; ++i) {
        Known& k = known[i];
        if (k.writable && std::memcmp(memory_of(k), bytes_of(k, k.content), page_size) != 0) {
            Page* p = new_page();
            std::memcpy(p->bytes, memory_of(k), page_size);
            unref(k.content);
            k.content = p;
        }
        if (k.content) k.content->refs++;
        s->pages[i] = k.content;
    }
    while (s->count && !s->pages[s->count - 1]) s->count--;
    return s;
}

void Rewinder::load(SavedState* s) {
    const size_t n = known_count;
    for (size_t i = 0; i < n; ++i) {
        Known& k = known[i];
        Page* p = i < s->count ? s->pages[i] : nullptr;
        if (p == k.content) {
            if (!k.writable) continue;
            if (std::memcmp(memory_of(k), bytes_of(k, p), page_size) == 0) {
                if (++k.quiet >= kQuietLoads) set_writable(k, false);
                continue;
            }
            k.quiet = 0;
        } else {
            if (!k.writable) set_writable(k, true);
            if (p) p->refs++;
            unref(k.content);
            k.content = p;
        }
        std::memcpy(memory_of(k), bytes_of(k, p), page_size);
    }
    if (n * page_size <= kSpareBytes) return;
    size_t needed = 0;
    for (const SavedState* o = saved_states; o; o = o->next) needed = o->count > needed ? o->count : needed;
    if ((n - needed) * page_size > kSpareBytes) forget(needed);
}

SavedState* Rewinder::retain(SavedState* s) {
    s->refs++;
    return s;
}

void Rewinder::drop(SavedState* s) {
    if (!s || --s->refs) return;
    (s->previous ? s->previous->next : saved_states) = s->next;
    if (s->next) s->next->previous = s->previous;
    for (size_t i = 0; i < s->count; ++i) unref(s->pages[i]);
    std::free(s->pages);
    std::free(s);
}

} // namespace ocgbridge::server
