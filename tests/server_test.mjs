#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// The server's line protocol, without card scripts or a card database:
//   node tests/server_test.mjs <ocgcore-bridge> [test...]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const [bin, ...only] = process.argv.slice(2);
if (!bin) { console.error('usage: server_test.mjs <ocgcore-bridge> [test...]'); process.exit(2); }

// next(): the next line of the server, or { exited } once it is gone.
function start(...args) {
  const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  proc.stdin.on('error', () => {});
  const lines = [];
  const waiting = [];
  const put = (v) => { const w = waiting.shift(); if (w) w(v); else lines.push(v); };
  createInterface({ input: proc.stdout }).on('line', (l) => put(JSON.parse(l)));
  proc.on('close', (code, signal) => put({ exited: signal ?? code }));
  return {
    next: () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => { waiting.push(r); })),
    send: (msg) => { proc.stdin.write(JSON.stringify(msg) + '\n'); },
    end: () => { proc.stdin.end(); },
  };
}

const tests = {
  // A type that is no string is a bad request like any other; the server goes on.
  async badType() {
    const s = start();
    assert.equal((await s.next()).type, 'ready');
    let id = 0;
    for (const type of [5, null, true, {}, ['hello']]) {
      s.send({ id: ++id, type });
      const r = await s.next();
      assert.deepEqual([r.id, r.ok, r.error?.code], [id, false, 'bad_request'], JSON.stringify(r));
    }
    s.send({ id: 'last', type: 'hello' });
    const r = await s.next();
    assert.deepEqual([r.id, r.ok], ['last', true]);
    s.end();
    assert.deepEqual(await s.next(), { exited: 0 });
  },

  // The same while an ask waits: the asking request gets its answer, the bad one its error after it.
  async badTypeDuringAsk() {
    const s = start('--cards-json', path.join(fixtures, 'mini-cards.json'));
    assert.equal((await s.next()).type, 'ready');
    const player = { main: Array(5).fill(600), startingHand: 1 };
    s.send({ id: 1, type: 'init', players: [player, player], responder: { ask: [['place'], []] } });
    assert.equal((await s.next()).result.state.pending.kind, 'idle');
    s.send({ id: 2, type: 'respond', answer: { action: 'summon', index: 0 } });
    const ask = await s.next();
    assert.deepEqual([ask.type, ask.prompt?.kind], ['ask', 'place']);
    s.send({ id: 3, type: 5 });
    s.send({ id: 4, type: 'answer', ask: 'x' });
    s.send({ type: 'answer', ask: ask.ask, answer: { player: 0, loc: 4, seq: 3 } });
    const r = await s.next();
    assert.deepEqual([r.id, r.ok, r.result?.answered[0]?.asked], [2, true, true], JSON.stringify(r));
    const bad = await s.next();
    assert.deepEqual([bad.id, bad.error?.code], [3, 'bad_request']);
    s.send({ id: 5, type: 'snapshot' });
    assert.equal((await s.next()).result.players[0].mzone[3]?.code, 600);
    s.end();
  },

  // Card data of the command line that could not be read: ready says so, and the server still runs.
  async cardsNotRead() {
    const missing = start('--cards-json', path.join(fixtures, 'missing.json'));
    const r = await missing.next();
    assert.deepEqual([r.type, r.protocol, r.error?.code], ['ready', 1, 'cards'], JSON.stringify(r));
    assert.match(r.error.message, /missing\.json/);
    missing.send({ id: 1, type: 'loadCards', json: path.join(fixtures, 'mini-cards.json') });
    assert.equal((await missing.next()).result.added, 7);
    missing.end();
    const read = start('--cards-json', path.join(fixtures, 'mini-cards.json'));
    assert.ok(!('error' in (await read.next())));
    read.end();
  },
};

const timer = setTimeout(() => { console.error('server: no reply in 30 s'); process.exit(1); }, 30_000);
let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  if (only.length && !only.includes(name)) continue;
  try { await test(); console.log(`server ${name}: ok`); } catch (e) { failed++; console.log(`server ${name}: FAILED\n${e.message}`); }
}
clearTimeout(timer);
process.exit(failed ? 1 : 0);
