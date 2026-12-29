// SPDX-License-Identifier: AGPL-3.0-or-later
// Included before Lua's lauxlib.c, whose allocator is the only one the engine's Lua states use.
#pragma once
#include <stdlib.h>
void* ocgbridge_lua_realloc(void* p, size_t size);
void ocgbridge_lua_free(void* p);
#define realloc ocgbridge_lua_realloc
#define free ocgbridge_lua_free
