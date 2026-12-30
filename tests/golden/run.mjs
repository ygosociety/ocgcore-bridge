#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Golden protocol tests: fixed-seed scenarios driven over protocol v1, each
// written as a transcript (one JSON line per step) and compared with the one
// in tests/golden/transcripts/. The same seed and inputs give the same duel.
//
//   node tests/golden/run.mjs --bin build/ocgcore-bridge --scripts <CardScripts> --cdb <cards.cdb>
//        [--extended-bin build/ocgcore-bridge-extended] [--update] [scenario...]
//
// Pinned data: CardScripts and BabelCDB at the commits in tests/golden/pins.json.
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const BIN = opt('--bin');
const SCRIPTS = opt('--scripts') ?? process.env.OCGCORE_BRIDGE_SCRIPTS;
const CDB = opt('--cdb') ?? process.env.OCGCORE_BRIDGE_CDB;
const EXTENDED_BIN = opt('--extended-bin');
const UPDATE = args.includes('--update');
const only = args.filter((a, i) => !a.startsWith('--') && !['--bin', '--scripts', '--cdb', '--extended-bin'].includes(args[i - 1]));
if (!BIN || !SCRIPTS || !CDB) {
  console.error('usage: run.mjs --bin <ocgcore-bridge> --scripts <CardScripts dir> --cdb <cards.cdb> [--update] [scenario...]');
  process.exit(2);
}
if (!fs.existsSync(SCRIPTS) || !fs.existsSync(CDB)) {
  console.log(`golden: skipped (no card data at ${SCRIPTS} / ${CDB}; see tests/golden/fetch-data.sh)`);
  process.exit(77); // ctest SKIP_RETURN_CODE
}
// The example deck lists (.ydk: codes under #main / #extra / !side).
const readYdk = (file) => {
  const deck = { main: [], extra: [] };
  let part = null;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim())) {
    if (line === '#main' || line === '#extra') part = line.slice(1);
    else if (line === '!side') part = null;
    else if (/^\d+$/.test(line) && part) deck[part].push(Number(line));
  }
  return deck;
};
const decks = {
  spellcasters: readYdk(path.join(here, '../../examples/decks/spellcasters.ydk')),
  classic: readYdk(path.join(here, '../../examples/decks/classic.ydk')),
};

// ── a minimal protocol client (no dependencies) ──
function startBridge(onAsk, { onEvent, bin = BIN, data = ['--cdb', CDB], env = {}, addressSpaceKb, openFiles } = {}) {
  const command = [bin, '--scripts', SCRIPTS, ...data];
  if (addressSpaceKb) command.unshift('sh', '-c', `ulimit -v ${addressSpaceKb}; exec "$@"`, 'sh');
  if (openFiles) command.unshift('sh', '-c', `ulimit -n ${openFiles}; exec "$@"`, 'sh');
  const proc = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const log = [];
  createInterface({ input: proc.stderr }).on('line', (line) => log.push(line));
  const waiting = new Map();
  let nextId = 1;
  // A bridge that ends by itself: whoever waits for a reply hears it.
  let died = null;
  proc.on('exit', (code, signal) => {
    died = Object.assign(new Error(`the bridge ended (${signal ?? `code ${code}`})`), { code: 'died' });
    for (const w of waiting.values()) w.reject(died);
    waiting.clear();
  });
  proc.stdin.on('error', () => {});
  let ready;
  const readyP = new Promise((r) => { ready = r; });
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'ready') return ready(msg);
    if (msg.type === 'event') return onEvent?.(msg.event, msg.session);
    if (msg.type === 'ask') {
      const answer = onAsk ? onAsk(msg) : null;
      proc.stdin.write(JSON.stringify({ type: 'answer', ask: msg.ask, answer: answer ?? null }) + '\n');
      return;
    }
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    msg.ok ? w.resolve(msg.result) : w.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
  });
  const call = (type, fields = {}, session) => new Promise((resolve, reject) => {
    if (died) return reject(died);
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    proc.stdin.write(JSON.stringify({ ...fields, id, type, ...(session ? { session } : {}) }) + '\n');
  });
  return { readyP, call, log, close: () => { proc.stdin.end(); } };
}

// mulberry32: a small seeded PRNG for the scripted players.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A random legal decision at an idle / battle / chain prompt.
function decide(p, rand) {
  const pick = (n) => Math.floor(rand() * n);
  if (p.kind === 'idle') {
    const moves = [];
    for (const [action, list] of [['summon', p.summonable], ['spsummon', p.spSummon], ['mset', p.mset], ['sset', p.sset], ['activate', p.activatable], ['repos', p.reposition]])
      list.forEach((_, index) => moves.push({ action, index }));
    if (p.toBattle) moves.push({ action: 'battle' });
    if (p.toEnd && (moves.length === 0 || rand() < 0.3)) return { action: 'end' };
    return moves.length ? moves[pick(moves.length)] : { action: 'end' };
  }
  if (p.kind === 'battle') {
    const moves = [];
    p.attackable.forEach((_, index) => moves.push({ action: 'attack', index }));
    p.activatable.forEach((_, index) => moves.push({ action: 'activate', index }));
    if (moves.length && rand() < 0.7) return moves[pick(moves.length)];
    return p.toMain2 && rand() < 0.5 ? { action: 'main2' } : p.toEnd ? { action: 'end' } : moves[0];
  }
  if (p.kind === 'chain') {
    if (!p.forced && (p.activatable.length === 0 || rand() < 0.6)) return { index: -1 };
    return { index: pick(p.activatable.length) };
  }
  return null;
}

// A legal answer to an in-effect prompt (asks and holds): the first one.
function firstAnswer(p) {
  switch (p.kind) {
    case 'card': return { indices: [...Array(Math.max(p.min, 1)).keys()].slice(0, p.candidates.length) };
    case 'tribute': {
      const indices = [];
      let sum = 0;
      for (let i = 0; i < p.candidates.length && sum < p.min; i++) { indices.push(i); sum += p.candidates[i].release || 1; }
      return { indices };
    }
    case 'unselectCard': return (p.finishable || p.cancelable) && p.min === 0 ? { index: -1 } : { index: 0 };
    case 'effectYesNo': return { yes: true };
    case 'yesNo': return { yes: false };
    case 'option': return { option: p.options.length - 1 };
    case 'position': { for (const b of [8, 4, 2, 1]) if (p.positions & b) return { position: b }; return null; }
    case 'place': {
      for (let s = 6; s >= 0; s--) if (!(p.flag & (1 << s))) return { player: p.player, loc: 4, seq: s };
      for (let s = 7; s >= 0; s--) if (!(p.flag & (1 << (s + 8)))) return { player: p.player, loc: 8, seq: s };
      return null;
    }
    default: return null;
  }
}

const lp = (snap) => snap.map((s) => s.lp);
const counts = (snap) => snap.map((s) => ({ hand: s.hand.length, deck: s.deckCount, grave: s.grave.length, field: s.mzone.filter(Boolean).length + s.szone.filter(Boolean).length }));

// Plays until the duel ends or `maxSteps`, one transcript line per decision.
async function play(b, out, { seed, maxSteps = 400, maxTurn = 12, hints, session, onPrompt }) {
  const rand = rng(seed);
  let st = (await b.call('state', {}, session)).state;
  for (let step = 0; step < maxSteps; step++) {
    if (st.ended) { out.push({ end: true, winner: st.winner, reason: st.reason, turn: st.turn }); return st; }
    if (st.turn > maxTurn) { out.push({ stop: 'turns', turn: st.turn }); return st; }
    const p = st.pending;
    let answer = decide(p, rand);
    if (!answer && onPrompt) answer = onPrompt(p);
    if (!answer) {
      const r = await b.call('advance', { answerFirst: true, hints }, session);
      out.push({ step, auto: p.kind, status: r.status, answered: r.answered.map((a) => a.kind) });
      st = r.state;
      if (r.status !== 'answered' && st.pending?.kind === p.kind && !onPrompt) { out.push({ stuck: p.kind }); return st; }
      continue;
    }
    const r = await b.call('respond', { answer, hints }, session);
    st = r.state;
    out.push({ step, kind: p.kind, player: p.player, answer, status: r.status, answered: r.answered.map((a) => a.kind), turn: st.turn, phase: st.phase });
  }
  out.push({ stop: 'steps' });
  return st;
}

const scenarios = {
  // A full duel between two decks with seeded random players; every in-effect
  // prompt gets the auto-responder's default.
  async duel(out) {
    const b = startBridge();
    await b.readyP;
    const st = (await b.call('init', {
      seed: 7, shuffleDecks: true,
      players: [{ main: decks.spellcasters.main, extra: decks.spellcasters.extra }, { main: decks.classic.main, extra: decks.classic.extra }],
    })).state;
    out.push({ start: st.pending.kind, player: st.pending.player, turn: st.turn });
    await play(b, out, { seed: 1, maxSteps: 500, maxTurn: 14 });
    const snap = (await b.call('snapshot')).players;
    out.push({ lp: lp(snap), counts: counts(snap) });
    const q = await b.call('take');
    out.push({ activations: q.activations.length, targets: q.targets.length, negations: q.negations.length, confirmed: q.confirmed.length });
    b.close();
  },

  // A board set up before the duel: a Monster Zone card, an Xyz with
  // materials, the first player attacking on turn 1.
  async puzzle(out) {
    const b = startBridge();
    await b.readyP;
    const st = (await b.call('init', {
      attackFirstTurn: true,
      players: [
        { startingHand: 0, board: [
          { code: 70781052, loc: 4, seq: 0, pos: 1 },
          { code: 71594310, loc: 4, seq: 2, pos: 1, materials: [69140098, 69140098] },
          { code: 55144522, loc: 2, seq: 0, pos: 10 },
        ], main: [40640057, 40640057, 40640057] },
        { lp: 3000, startingHand: 0, board: [{ code: 44095762, loc: 8, seq: 1, pos: 10 }], main: [40640057, 40640057] },
      ],
    })).state;
    out.push({ start: st.pending.kind, actions: { summonable: st.pending.summonable.length, activatable: st.pending.activatable.map((a) => a.code), toBattle: st.pending.toBattle } });
    const snap = (await b.call('snapshot')).players;
    out.push({ overlay: snap[0].mzone[2]?.overlay ?? null, atk: snap[0].mzone.map((c) => c?.atk ?? null) });
    // Straight to battle; attack directly with everything that can.
    let r = { state: st };
    for (let i = 0; i < 60 && !r.state.ended; i++) {
      const p = r.state.pending;
      let answer = null;
      if (p.kind === 'idle') answer = p.toBattle ? { action: 'battle' } : { action: 'end' };
      else if (p.kind === 'battle') answer = p.attackable.length ? { action: 'attack', index: 0 } : { action: 'end' };
      else if (p.kind === 'chain') answer = { index: p.forced ? 0 : -1 };
      r = answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true });
      out.push({ step: i, kind: p.kind, answer, status: r.status, answered: r.answered.map((a) => a.kind), lp: lp((await b.call('snapshot')).players) });
    }
    out.push({ ended: !!r.state.ended, winner: r.state.winner ?? null });
    b.close();
  },

  // Forks: two lines from the same position, each in its own copy; the duel
  // itself does not move, and a fork of a fork works.
  async fork(out) {
    const b = startBridge();
    await b.readyP;
    await b.call('init', { seed: 3, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
    const before = counts((await b.call('snapshot')).players);
    const f1 = (await b.call('fork')).session;
    const f2 = (await b.call('fork')).session;
    const a = []; await play(b, a, { seed: 11, maxSteps: 60, maxTurn: 3, session: f1 });
    const c = []; await play(b, c, { seed: 12, maxSteps: 60, maxTurn: 3, session: f2 });
    out.push({ fork1: a.length, fork1End: counts((await b.call('snapshot', {}, f1)).players) });
    out.push({ fork2: c.length, fork2End: counts((await b.call('snapshot', {}, f2)).players) });
    const nested = (await b.call('fork', {}, f1)).session;
    const n = []; await play(b, n, { seed: 13, maxSteps: 20, maxTurn: 4, session: nested });
    out.push({ nested: nested.split('/').length, nestedSteps: n.length });
    await b.call('destroy', {}, nested);
    await b.call('destroy', {}, f1);
    await b.call('destroy', {}, f2);
    const after = counts((await b.call('snapshot')).players);
    out.push({ unchanged: JSON.stringify(before) === JSON.stringify(after), main: after });
    try { await b.call('state', {}, f1); out.push({ gone: false }); } catch (e) { out.push({ gone: e.code }); }
    b.close();
  },

  // batch: the same requests one by one in one fork and as one batch in
  // another give the same duel; "if" skips, the first error ends a batch, and
  // a batch reaches a fork of a fork.
  async batch(out) {
    const b = startBridge();
    await b.readyP;
    await b.call('init', { seed: 3, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
    const f1 = (await b.call('fork')).session;
    const f2 = (await b.call('fork')).session;
    const rand = rng(17);
    const requests = [];
    let st = (await b.call('state', {}, f1)).state;
    for (let i = 0; i < 40 && !st.ended && st.turn <= 3; i++) {
      const answer = decide(st.pending, rand);
      const req = answer ? { type: 'respond', answer } : { type: 'advance', answerFirst: true };
      requests.push(req);
      const { type, ...fields } = req;
      st = (await b.call(type, fields, f1)).state;
    }
    const r = await b.call('batch', { requests }, f2);
    const snap1 = (await b.call('snapshot', {}, f1)).players;
    const snap2 = (await b.call('snapshot', {}, f2)).players;
    out.push({ requests: requests.length, results: r.results.length, allOk: r.results.every((x) => x.ok && !('state' in x.result)),
      sameState: JSON.stringify(r.state) === JSON.stringify((await b.call('state', {}, f1)).state), sameSnapshot: JSON.stringify(snap1) === JSON.stringify(snap2), turn: r.state.turn });
    const c = await b.call('batch', { requests: [
      { type: 'autoAnswer' },
      { type: 'advance', if: 'answered' },
      { type: 'state', if: ['none', 'held'] },
      { type: 'encode', answer: { action: 'nothing' } },
      { type: 'process' },
    ] }, f2);
    out.push({ conditional: c.results.map((x) => (x.skipped ? 'skipped' : x.ok ? 'ok' : x.error.code)), status: c.results[0].result.status });
    const nested = (await b.call('fork', {}, f2)).session;
    const n = await b.call('batch', { requests: [{ type: 'snapshot' }, { type: 'fork' }] }, nested);
    out.push({ nested: nested.split('/').length, results: n.results.map((x) => (x.ok ? Object.keys(x.result).join(',') : x.error.code)), sameAsParent: JSON.stringify(n.results[0].result.players) === JSON.stringify(snap2) });
    const empty = await b.call('batch', { requests: [] });
    out.push({ empty: empty.results.length, main: empty.state.duel });
    try { await b.call('batch', {}); out.push({ noRequests: 'ok' }); } catch (e) { out.push({ noRequests: e.code }); }
    b.close();
  },

  // The ask hook: player 0's in-effect prompts are put to the caller.
  // detach: a fork made in a fork that the main process talks to directly. It
  // is the same copy as a nested fork made at the same moment, it outlives
  // the fork it was made from, and no process is left once the bridge exits.
  async detach(out) {
    const b = startBridge();
    await b.readyP;
    await b.call('init', { seed: 3, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
    const pids = [(await b.call('hello')).pid];
    const f1 = (await b.call('fork')).session;
    await play(b, [], { seed: 11, maxSteps: 20, maxTurn: 3, session: f1 });
    const d1 = await b.call('fork', { detach: true }, f1);
    const n1 = (await b.call('fork', {}, f1)).session;
    const a = []; await play(b, a, { seed: 21, maxSteps: 30, maxTurn: 4, session: d1.session });
    const c = []; await play(b, c, { seed: 21, maxSteps: 30, maxTurn: 4, session: n1 });
    const snap = async (s) => JSON.stringify((await b.call('snapshot', {}, s)).players);
    out.push({ d1: d1.session, detached: d1.detached, nested: n1, sameAsNested: JSON.stringify(a) === JSON.stringify(c) && (await snap(d1.session)) === (await snap(n1)), steps: a.length });
    const d2 = await b.call('fork', { detach: true }, n1);
    const d3 = await b.call('fork', { detach: true });
    out.push({ d2: d2.session, d3: d3.session, d3detached: d3.detached, d2fork: (await b.call('hello', {}, d2.session)).fork });
    for (const s of [f1, n1, d1.session, d2.session, d3.session]) pids.push((await b.call('hello', {}, s)).pid);
    await b.call('destroy', {}, f1);
    let nestedGone;
    try { await b.call('state', {}, n1); nestedGone = false; } catch (e) { nestedGone = e.code; }
    out.push({ afterParentDestroyed: { nested: nestedGone, d1: (await b.call('state', {}, d1.session)).state.duel, d2: (await b.call('state', {}, d2.session)).state.duel } });
    await b.call('destroy', {}, d2.session);
    b.close();
    const alive = () => pids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }).length;
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    out.push({ processes: pids.length, distinct: new Set(pids).size, leftAfterExit: alive() });
  },

  // rewind: the forks of a fork made with it are states of one process. Each
  // plays like a fork in a process of its own, more often than it takes for
  // quiet pages to be watched again, and also when two take turns.
  async rewind(out) {
    const b = startBridge();
    await b.readyP;
    await b.call('init', { seed: 3, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
    const fork = async (from, fields = {}) => (await b.call('fork', fields, from)).session;
    const run = async (session, seed, maxSteps = 30) => { const lines = []; await play(b, lines, { seed, maxSteps, maxTurn: 6, session }); return JSON.stringify(lines); };
    const snap = async (s) => JSON.stringify((await b.call('snapshot', {}, s)).players);
    const pid = async (s) => (await b.call('hello', {}, s)).pid;
    const root = await fork(undefined, { detach: true, rewind: true });
    const plain = await fork();
    out.push({ sameStart: (await run(root, 11, 20)) === (await run(plain, 11, 20)) });
    const start = await snap(root);
    let same = 0;
    for (let seed = 1; seed <= 50; seed++) {
      const r = await fork(root, { detach: true });
      const p = await fork(plain);
      if ((await run(r, seed)) === (await run(p, seed)) && (await snap(r)) === (await snap(p))) same++;
      await b.call('destroy', {}, r);
      await b.call('destroy', {}, p);
    }
    out.push({ lines: 50, same, rootMoved: (await snap(root)) !== start });
    const [x, y, px, py] = [await fork(root, { detach: true }), await fork(root, { detach: true }), await fork(plain), await fork(plain)];
    let turns = 0;
    for (let i = 0; i < 6; i++) if ((await run(x, 30 + i, 3)) === (await run(px, 30 + i, 3)) && (await run(y, 60 + i, 3)) === (await run(py, 60 + i, 3))) turns++;
    const z = await fork(x, { detach: true });
    await b.call('destroy', {}, x);
    await b.call('destroy', {}, root);
    out.push({ takingTurns: turns, copyOutlivesItsSource: (await snap(z)) === (await snap(px)) && (await run(z, 7)) === (await run(px, 7)) });
    let refused;
    try { await b.call('fork', {}, y); } catch (e) { refused = e.code; }
    let again;
    try { await b.call('init', { players: [] }, y); } catch (e) { again = e.code; }
    const pids = [await pid(), await pid(y), await pid(z)];
    const w = await fork(y, { detach: true });
    await b.call('exit', {}, w);
    out.push({ exitEndsOne: (await snap(y)) === (await snap(py)) });
    out.push({ plainForkOfOne: refused, initInOne: again, oneProcess: pids[1] === pids[2] && pids[0] !== pids[1] });
    // Its process gone: every session of it is, also for a fork, which asks the process nothing.
    process.kill(pids[1], 'SIGKILL');
    const code = async (type, s) => { try { await b.call(type, type === 'fork' ? { detach: true } : {}, s); return 'ok'; } catch (e) { return e.code; } };
    out.push({ killed: [await code('state', y), await code('fork', z), await code('state', z)], duel: await code('state') });
    b.close();
    const alive = () => pids.filter((id) => { try { process.kill(id, 0); return true; } catch { return false; } }).length;
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    out.push({ leftAfterExit: alive() });
  },

  // Lines of a rewind fork that load a card's script for the first time (read() into
  // memory that is watched), and one that takes far more memory than the others.
  async rewindScripts(out) {
    const b = startBridge();
    await b.readyP;
    await b.call('init', {
      scriptDirs: [path.join(here, '../fixtures/scripts'), '', 'official'],
      players: [
        { startingHand: 0, board: [{ code: 73915051, loc: 2, seq: 0, pos: 10 }, { code: 55144522, loc: 2, seq: 1, pos: 10 }], main: Array(5).fill(5053103) },
        { startingHand: 0, main: Array(5).fill(5053103) },
      ],
    });
    const roots = [(await b.call('fork', { detach: true, rewind: true })).session, (await b.call('fork')).session];
    const line = async (root, code) => {
      const session = (await b.call('fork', { detach: true }, root)).session;
      let st = (await b.call('state', {}, session)).state;
      let used = false;
      for (let i = 0; i < 20 && !(used && st.pending.kind === 'idle'); i++) {
        const p = st.pending;
        const answer = p.kind === 'idle' ? { action: 'activate', index: p.activatable.findIndex((a) => a.code === code) } : p.kind === 'chain' ? { index: -1 } : null;
        used ||= p.kind === 'idle';
        st = (answer ? await b.call('respond', { answer }, session) : await b.call('advance', { answerFirst: true }, session)).state;
      }
      const [me] = (await b.call('snapshot', {}, session)).players;
      const seq = me.mzone.findIndex(Boolean);
      const atk = seq < 0 ? null : (await b.call('query', { name: 'fieldCard', args: { ctrl: 0, loc: 4, seq } }, session)).value.atk;
      await b.call('destroy', {}, session);
      return { lp: me.lp, atk };
    };
    for (const code of [73915051, 73915051, 55144522, 73915051]) out.push({ code, rewind: await line(roots[0], code), process: await line(roots[1], code) });
    // The memory of that line is given back (looked at on Linux only).
    let mb = 0;
    if (process.platform === 'linux') mb = fs.readFileSync(`/proc/${(await b.call('hello', {}, roots[0])).pid}/statm`, 'utf8').split(' ')[1] * 4096 / 1048576;
    if (mb >= 150) console.log(`rewindScripts: ${Math.round(mb)} MB left`);
    out.push({ givenBack: mb < 150 });
    b.close();
  },

  // No rewind: turned off, or refused by the system (too little address space; Linux only,
  // macOS has no such limit). The fork and those made of it are ordinary detached forks.
  async rewindRefused(out) {
    const linux = process.platform === 'linux';
    for (const [why, options, one, says] of [
      ['on', {}, true, 0],
      ['OCGBRIDGE_REWIND=0', { env: { OCGBRIDGE_REWIND: '0' } }, false, 0],
      ['OCGBRIDGE_HEAP=0', { env: { OCGBRIDGE_HEAP: '0' } }, false, 0],
      ['no room', { addressSpaceKb: linux ? 1600000 : 0 }, !linux, linux ? 1 : 0],
      // The start-up self-test (Rewinder::self_test) fails, or the process dies in it: the parent falls back to ordinary forks and says so.
      ['self-test fails', { env: { OCGBRIDGE_REWIND_SELFTEST: 'fail' } }, false, 1],
      ['self-test dies', { env: { OCGBRIDGE_REWIND_SELFTEST: 'crash' } }, false, 1],
    ]) {
      const b = startBridge(null, options);
      await b.readyP;
      await b.call('init', { seed: 3, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
      const made = [];
      const replies = [];
      for (const from of [undefined, undefined, 0, 2]) {
        const r = await b.call('fork', { detach: true, rewind: true }, made[from]);
        replies.push(r);
        made.push(r.session);
      }
      const lines = [];
      for (const session of made) { await play(b, lines, { seed: 5, maxSteps: 10, session }); lines.push({ session }); }
      const pids = [];
      for (const session of made) pids.push((await b.call('hello', {}, session)).pid);
      const said = b.log.filter((l) => l.includes('rewind could not start')).length;
      out.push({ why, asExpected: (pids[0] === pids[2] && pids[2] === pids[3]) === one && said === says, replies, last: lines.at(-2) });
      b.close();
    }
  },

  async ask(out) {
    const asked = [];
    const b = startBridge((msg) => { asked.push(msg.prompt.kind); return firstAnswer(msg.prompt); });
    await b.readyP;
    await b.call('init', {
      seed: 21, shuffleDecks: true,
      responder: { ask: [['card', 'tribute', 'unselectCard', 'effectYesNo', 'yesNo', 'option', 'position', 'place'], null] },
      players: [{ main: decks.spellcasters.main, extra: decks.spellcasters.extra }, { main: decks.classic.main, extra: decks.classic.extra }],
    });
    const lines = [];
    await play(b, lines, { seed: 5, maxSteps: 200, maxTurn: 8 });
    out.push(...lines);
    out.push({ asked: asked.length, kinds: [...new Set(asked)].sort() });
    b.close();
  },

  // Holds: player 1's in-effect prompts are left for the caller and answered with respond.
  async hold(out) {
    const b = startBridge();
    await b.readyP;
    await b.call('init', { seed: 33, shuffleDecks: true, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
    let held = 0;
    const lines = [];
    await play(b, lines, {
      seed: 9, maxSteps: 250, maxTurn: 8, hints: { hold: [1] },
      onPrompt: (p) => { held++; return firstAnswer(p); },
    });
    out.push(...lines);
    out.push({ held });
    b.close();
  },
};

// The extension points over the protocol: ask "*", manual kinds, replacement
// defaults, events (subscribe and drop) and the built-in queries.
scenarios.extend = async (out) => {
  const asked = {};
  const events = {};
  const b = startBridge((msg) => { asked[msg.prompt.kind] = (asked[msg.prompt.kind] ?? 0) + 1; return firstAnswer(msg.prompt); },
    { onEvent: (e) => { events[e.name] = (events[e.name] ?? 0) + 1; } });
  await b.readyP;
  const hello = await b.call('hello');
  out.push({ queries: hello.queries });
  out.push({ card: await b.call('query', { name: 'card', args: { code: 89631139 } }) });
  await b.call('init', {
    seed: 17, shuffleDecks: true, recordMessages: true,
    responder: { ask: [['*'], null], manual: ['effectYesNo'], defaults: { position: { position: 4 }, option: { option: 0 } } },
    events: { subscribe: ['chaining', 'damage', 'summoning', 'spsummoning', 'hint', 'win'], drop: ['hint'] },
    players: [{ main: decks.spellcasters.main, extra: decks.spellcasters.extra }, { main: decks.classic.main, extra: decks.classic.extra }],
  });
  let manual = 0;
  const lines = [];
  await play(b, lines, {
    seed: 3, maxSteps: 250, maxTurn: 8,
    onPrompt: (p) => { if (p.kind === 'effectYesNo') { manual++; return { yes: true }; } return null; },
  });
  out.push(...lines);
  const recorded = (await b.call('take', { queues: ['messages'] })).messages;
  const snap = (await b.call('snapshot')).players;
  const seq = snap[1].mzone.findIndex(Boolean);
  const fc = seq >= 0 ? await b.call('query', { name: 'fieldCard', args: { ctrl: 1, loc: 4, seq } }) : null;
  out.push({ asked, manual, events, hintsRecorded: recorded.filter((m) => m.msg === 2).length, fieldCard: fc });
  out.push({ chain: await b.call('query', { name: 'chain' }) });
  try { await b.call('query', { name: 'nope' }); } catch (e) { out.push({ unknownQuery: e.code }); }
  b.close();
};

// A forced chain window with a continuous effect the game applies (pending.lingering): two
// "Mulcharmy" End Phase effects of a hand of 9, a Quick-Play in hand. Without
// responder.applyLingering the window is a decision; with it the engine applies them in order
// (3 random cards to the Deck, then nothing) and no window is left.
scenarios.lingering = async (out) => {
  for (const applyLingering of [false, true]) {
    const b = startBridge();
    await b.readyP;
    const hand = [42141493, 84192580, 73915051, ...Array(8).fill(5053103)];
    let st = (await b.call('init', {
      seed: 5,
      ...(applyLingering ? { responder: { applyLingering: true } } : {}),
      players: [
        { startingHand: 0, board: hand.map((code) => ({ code, loc: 2, seq: 0, pos: 10 })), main: Array(10).fill(5053103) },
        { startingHand: 0, board: [], main: Array(10).fill(5053103) },
      ],
    })).state;
    const windows = [];
    let ordinary = 0, ordinaryLingering = 0;
    let activated = 0;
    for (let i = 0; i < 40 && !st.ended && st.turn === 1; i++) {
      const p = st.pending;
      let answer;
      if (p.kind === 'idle') {
        const mul = p.activatable.findIndex((a) => a.code === [42141493, 84192580][activated]);
        if (mul >= 0) { answer = { action: 'activate', index: mul }; activated++; } else answer = { action: 'end' };
      } else if (p.kind === 'chain') {
        if (p.lingering.some(Boolean)) windows.push({ player: p.player, forced: p.forced, codes: p.activatable.map((a) => a.code), lingering: p.lingering });
        // Every other window of the turn (the activations' chain windows, the phases'): all false.
        else { ordinary++; if (p.lingering.length !== p.activatable.length) ordinaryLingering++; }
        const l = p.lingering.indexOf(true);
        answer = { index: l >= 0 ? l : p.forced ? 0 : -1 };
      }
      const r = answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true });
      st = r.state;
    }
    const snap = (await b.call('snapshot')).players;
    out.push({ applyLingering, windows, ordinary, ordinaryLingering, turn: st.turn, hand: snap[0].hand.length, deck: snap[0].deckCount });
    b.close();
  }
  // A forced window with no lingering entry is left alone: a Spirit monster's mandatory End Phase
  // return (Yata-Garasu, a trigger, not a continuous effect) stays the caller's window.
  const b = startBridge();
  await b.readyP;
  let st = (await b.call('init', {
    responder: { applyLingering: true },
    players: [
      { startingHand: 0, board: [{ code: 3078576, loc: 2, seq: 0, pos: 10 }], main: Array(10).fill(5053103) },
      { startingHand: 0, board: [], main: Array(10).fill(5053103) },
    ],
  })).state;
  const seen = [];
  for (let i = 0; i < 30 && !st.ended && st.turn === 1; i++) {
    const p = st.pending;
    let answer;
    if (p.kind === 'idle') answer = p.summonable.length ? { action: 'summon', index: 0 } : { action: 'end' };
    else if (p.kind === 'chain') {
      if (p.activatable.some((a) => a.code === 3078576)) seen.push({ forced: p.forced, codes: p.activatable.map((a) => a.code), lingering: p.lingering });
      answer = { index: p.forced ? 0 : -1 };
    }
    const r = answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true });
    st = r.state;
  }
  const snap = (await b.call('snapshot')).players;
  out.push({ forcedTrigger: seen, yataInHand: snap[0].hand.some((c) => c?.code === 3078576) });
  b.close();
};

// Which effect each activation used (activations' desc, from MSG_CHAINING): a face-up Mind Shuffle
// (a Continuous Trap with two effects on the field) uses its first effect, a Set one is activated
// as a card (no description), and each desc is the one of the activatable entry answered.
scenarios.chainingDesc = async (out) => {
  const b = startBridge();
  await b.readyP;
  let st = (await b.call('init', {
    players: [
      { startingHand: 0, board: [
        { code: 24749710, loc: 8, seq: 0, pos: 1 },
        { code: 24749710, loc: 8, seq: 1, pos: 10 },
        { code: 5053103, loc: 2, seq: 0, pos: 10 },
      ], main: [50073633, 50073633, 5053103, 5053103, 5053103] },
      { startingHand: 0, board: [], main: Array(10).fill(5053103) },
    ],
  })).state;
  await b.call('take');
  const used = [];
  for (let i = 0; i < 30 && !st.ended && st.turn === 1 && used.length < 2; i++) {
    const p = st.pending;
    let answer;
    const k = (p.kind === 'idle' || p.kind === 'chain') && p.player === 0
      ? p.activatable.findIndex((a) => a.code === 24749710 && a.seq === [0, 1][used.length]) : -1;
    if (k >= 0) {
      const a = p.activatable[k];
      used.push({ kind: p.kind, seq: a.seq, entryDesc: a.desc });
      answer = p.kind === 'idle' ? { action: 'activate', index: k } : { index: k };
    } else if (p.kind === 'idle') answer = { action: 'end' };
    else if (p.kind === 'chain') answer = { index: p.forced ? 0 : -1 };
    const r = answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true });
    st = r.state;
    if (k >= 0) {
      const acts = (await b.call('take', { queues: ['activations'] })).activations;
      used[used.length - 1].activations = acts.map((a) => ({ code: a.code, loc: a.loc, seq: a.seq, desc: a.desc, option: a.option ?? null }));
    }
  }
  out.push({ used, firstEffect: String(24749710 * 2 ** 20), same: used.every((u) => u.activations?.[0]?.desc === u.entryDesc) });
  b.close();
  // Its second effect, in answer to the opponent's activation (their own Mind Shuffle's first):
  // return Black Chaos the Ultimate Magical Swordsman, Special Summon Magician of Dark Chaos.
  const b2 = startBridge();
  await b2.readyP;
  st = (await b2.call('init', {
    players: [
      { startingHand: 0, board: [
        { code: 24749710, loc: 8, seq: 0, pos: 1 },
        { code: 98684220, loc: 4, seq: 0, pos: 1 },
        { code: 44001993, loc: 2, seq: 0, pos: 10 },
      ], main: Array(5).fill(5053103) },
      { startingHand: 0, board: [
        { code: 24749710, loc: 8, seq: 0, pos: 1 },
        { code: 5053103, loc: 2, seq: 0, pos: 10 },
      ], main: [50073633, ...Array(4).fill(5053103)] },
    ],
  })).state;
  await b2.call('take');
  const steps = [];
  for (let i = 0; i < 30 && !st.ended && st.turn === 1 && steps.length < 2; i++) {
    const p = st.pending;
    let answer;
    // Player 1 first (its first effect), then player 0 (its second effect, the only one it may use then).
    const want = steps.length === 0 ? 1 : 0;
    const k = p.kind === 'chain' && p.player === want ? p.activatable.findIndex((a) => a.code === 24749710) : -1;
    if (k >= 0) {
      steps.push({ player: p.player, entryDesc: p.activatable[k].desc });
      answer = { index: k };
    } else if (p.kind === 'idle') answer = { action: 'end' };
    else if (p.kind === 'chain') answer = { index: p.forced ? 0 : -1 };
    const r = answer ? await b2.call('respond', { answer }) : await b2.call('advance', { answerFirst: true });
    st = r.state;
    if (k >= 0) steps[steps.length - 1].activations = (await b2.call('take', { queues: ['activations'] })).activations.map((a) => ({ code: a.code, ctrl: a.ctrl, desc: a.desc, option: a.option ?? null }));
  }
  out.push({ steps, secondEffect: String(24749710 * 2 ** 20 + 1) });
  b2.close();
};

// The option an activation chose ("Activate 1 of these effects"): Vidolium's Pendulum Effect, each
// option in turn (responder.defaults.option), on the activation entry (option) and in the options queue.
scenarios.chainingOption = async (out) => {
  for (const option of [0, 1]) {
    const b = startBridge();
    await b.readyP;
    let st = (await b.call('init', {
      responder: { defaults: { option: { option } } },
      puzzleScript: path.join(here, '../fixtures/vidolium.lua'),
    })).state;
    await b.call('take');
    let row = null;
    for (let i = 0; i < 30 && !st.ended && st.turn === 1 && !row; i++) {
      const p = st.pending;
      let answer;
      const k = p.kind === 'idle' ? p.activatable.findIndex((a) => a.code === 70488851) : -1;
      if (k >= 0) answer = { action: 'activate', index: k };
      else if (p.kind === 'idle') answer = { action: 'end' };
      else if (p.kind === 'chain') answer = { index: p.forced ? 0 : -1 };
      const r = answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true });
      st = r.state;
      if (k >= 0) {
        const q = await b.call('take', { queues: ['activations', 'options'] });
        row = { option, entryDesc: p.activatable[k].desc, activations: q.activations.map((a) => ({ code: a.code, desc: a.desc, option: a.option ?? null })), options: q.options };
      }
    }
    out.push({ ...row, strings: [String(70488851 * 2 ** 20 + 4), String(70488851 * 2 ** 20 + 5)] });
    b.close();
  }
};

// The card data of a YGOPRODeck-style list (tests/fixtures/card-list.json) with data/setcodes.json,
// played: a Pendulum Summon, a Trap Monster's stats, an archetype the list only names.
const cardList = {
  data: [
    '--cards-json', path.join(here, '../fixtures/card-list.json'),
    '--setcodes', path.join(here, '../../data/setcodes.json'),
    '--archetypes', path.join(SCRIPTS, 'archetype_setcode_constants.lua'),
  ],
};

// Scales 1 (Dragonpulse Magician) and 8 (Dragonpit Magician): Levels 2-7 can be Pendulum Summoned,
// so Flash Knight (a Level 4 Pendulum Monster), Gemini Elf (4) and Dark Magician (7), not Blue-Eyes (8).
scenarios.pendulumCardList = async (out) => {
  const b = startBridge(null, cardList);
  await b.readyP;
  for (const code of [15146890, 51531505, 17390179]) {
    const card = (await b.call('query', { name: 'card', args: { code } })).value;
    out.push({ code, level: card.level, lscale: card.lscale, rscale: card.rscale });
  }
  const hand = [15146890, 51531505, 17390179, 69140098, 46986414, 89631139];
  let st = (await b.call('init', {
    players: [
      { startingHand: 0, board: hand.map((code, seq) => ({ code, loc: 2, seq, pos: 10 })), main: Array(5).fill(69140098) },
      { startingHand: 0, main: Array(5).fill(69140098) },
    ],
  })).state;
  const scales = [15146890, 51531505];
  let summoned = false;
  const offered = new Set();
  for (let i = 0; i < 40 && !st.ended && st.turn === 1; i++) {
    const p = st.pending;
    let answer = null;
    if (p.kind === 'idle') {
      const k = scales.length ? p.activatable.findIndex((a) => a.code === scales[0]) : -1;
      if (k >= 0) { scales.shift(); answer = { action: 'activate', index: k }; }
      else if (!summoned && p.spSummon.length) {
        out.push({ normalSummon: p.summonable.map((c) => c.code), spSummon: p.spSummon.map((c) => ({ code: c.code, loc: c.loc, seq: c.seq })) });
        summoned = true;
        answer = { action: 'spsummon', index: 0 };
      } else break;
    } else if (p.kind === 'unselectCard' || p.kind === 'card') {
      p.candidates.forEach((c) => offered.add(c.code));
      answer = p.kind === 'card' ? { indices: p.candidates.map((_, k) => k).slice(0, p.max) }
        : p.candidates.length && !(p.finishable && p.selectCount >= 3) ? { index: 0 } : { index: -1 };
    } else answer = p.kind === 'chain' ? { index: p.forced ? 0 : -1 } : firstAnswer(p);
    const hints = { hold: [0] };
    st = (answer ? await b.call('respond', { answer, hints }) : await b.call('advance', { answerFirst: true, hints })).state;
  }
  const [me] = (await b.call('snapshot')).players;
  const field = [];
  for (const [seq, c] of me.mzone.entries()) {
    if (!c) continue;
    const card = (await b.call('query', { name: 'fieldCard', args: { ctrl: 0, loc: 4, seq } })).value;
    field.push({ code: card.code, level: card.level, atk: card.atk });
  }
  out.push({ offered: [...offered].sort((x, y) => x - y), field, hand: me.hand.map((c) => c.code) });
  b.close();
};

// Embodiment of Apophis (a Trap that becomes a Level 4 monster, 1600/1800) and E - Emergency Call
// with only Wroughtweiler in the Deck (no "Elemental HERO" card, though the list files it under it).
scenarios.trapMonsterCardList = async (out) => {
  const b = startBridge(null, cardList);
  await b.readyP;
  out.push({ token: (await b.call('query', { name: 'card', args: { code: 17418745 } })).value });
  let st = (await b.call('init', {
    players: [
      { startingHand: 0, board: [{ code: 28649820, loc: 8, seq: 0, pos: 10 }, { code: 213326, loc: 2, seq: 0, pos: 10 }], main: Array(5).fill(6480253) },
      { startingHand: 0, main: Array(5).fill(69140098) },
    ],
  })).state;
  const activatable = new Set();
  let used = false;
  for (let i = 0; i < 40 && !st.ended && st.turn === 1; i++) {
    const p = st.pending;
    let answer = null;
    if (p.player === 0 && (p.kind === 'idle' || p.kind === 'chain')) p.activatable.forEach((a) => activatable.add(a.code));
    const k = !used && p.player === 0 && (p.kind === 'idle' || p.kind === 'chain') ? p.activatable.findIndex((a) => a.code === 28649820) : -1;
    if (k >= 0) { used = true; answer = p.kind === 'idle' ? { action: 'activate', index: k } : { index: k }; }
    else if (p.kind === 'idle' && used) break;
    else if (p.kind === 'idle') answer = { action: 'end' };
    else if (p.kind === 'chain') answer = { index: p.forced ? 0 : -1 };
    st = (answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true })).state;
  }
  const [me] = (await b.call('snapshot')).players;
  const seq = me.mzone.findIndex((c) => c?.code === 28649820);
  const card = seq >= 0 ? (await b.call('query', { name: 'fieldCard', args: { ctrl: 0, loc: 4, seq } })).value : null;
  out.push({ activatable: [...activatable].sort((x, y) => x - y), monster: card && { atk: card.atk, def: card.def, level: card.level, race: card.race, attribute: card.attribute } });
  b.close();
};

// Cards the engine knows by a number that the list has only as an artwork (Monster Reborn) or not at
// all (Amazoness Dramatic Rescue): with `defaultsVersion: 2` they have their archetype and can be declared.
scenarios.otherNumbers = async (out) => {
  const b = startBridge(null, { data: ['--cards-json', path.join(here, '../fixtures/aliases.json'), ...cardList.data.slice(2)] });
  await b.readyP;
  const hand = (codes) => codes.map((code, seq) => ({ code, loc: 2, seq, pos: 10 }));
  const elves = Array(5).fill(69140098);
  for (const defaultsVersion of [1, 2]) {
    const start = async (mine, theirs, main) => (await b.call('init', { responder: { holdKinds: ['announceCard'], defaultsVersion }, players: [{ startingHand: 0, board: mine, main }, { startingHand: 0, board: hand(theirs), main: elves }] })).state;
    let st = await start(hand([57312333]), [], [...elves, 5059914]);
    const cards = {};
    for (const code of [83764718, 83764719, 101403074, 30933452]) cards[code] = (await b.call('query', { name: 'card', args: { code } })).value?.alias ?? null;
    out.push({ defaultsVersion, aliases: cards, amazonessCall: st.pending.activatable.map((c) => c.code) });
    for (const name of [83764718, 101403074, 5059914]) {
      st = await start([{ code: 15800838, loc: 8, seq: 0, pos: 10 }, ...hand([69140098])], [83764719, 69140098, 83764718, 5059914], elves);
      st = (await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((c) => c.code === 15800838) }, hints: { hold: [0] } })).state;
      const fit = (await b.call('query', { name: 'declarable', args: { codes: [83764719, 83764718, 5059914, 101403074, 30933452, 100460029, 69140098] } })).value;
      let refused;
      try { st = (await b.call('respond', { answer: { code: name } })).state; } catch (e) { refused = e.code; }
      for (let i = 0; !refused && i < 10 && st.pending.kind === 'chain'; i++) st = (await b.call('respond', { answer: { index: -1 } })).state;
      const { players } = await b.call('snapshot');
      out.push({ name, fit, refused, pending: st.pending.kind, theirHand: players[1].hand.map((c) => c.code), theirGrave: players[1].grave.map((c) => c.code) });
    }
  }
  b.close();
};

// Creature Swap with one Gemini Elf on each side: only `owner` tells that they changed places.
scenarios.snapshotOwner = async (out) => {
  const b = startBridge();
  await b.readyP;
  const elf = { code: 69140098, loc: 4, seq: 0, pos: 1 };
  let st = (await b.call('init', {
    players: [
      { startingHand: 0, board: [elf, { code: 31036355, loc: 2, seq: 0, pos: 10 }], main: Array(5).fill(5053103) },
      { startingHand: 0, board: [elf, { code: 44095762, loc: 8, seq: 1, pos: 10 }], main: Array(5).fill(5053103) },
    ],
  })).state;
  const field = async () => (await b.call('snapshot')).players.map((p) => [...p.mzone, ...p.szone].filter(Boolean).map((c) => ({ code: c.code, position: c.position, owner: c.owner })));
  out.push({ before: await field() });
  const swap = st.pending.activatable.findIndex((a) => a.code === 31036355);
  st = (await b.call('respond', { answer: { action: 'activate', index: swap } })).state;
  while (st.pending.kind === 'chain') st = (await b.call('respond', { answer: { index: -1 } })).state;
  out.push({ after: await field(), grave: (await b.call('snapshot')).players[0].grave });
  b.close();
};

// An EDOPro-style puzzle script (init.puzzleScript).
scenarios.luaPuzzle = async (out) => {
  const b = startBridge();
  await b.readyP;
  let r = { state: (await b.call('init', { puzzleScript: path.join(here, '../../examples/puzzles/lethal.lua') })).state };
  const snap = (await b.call('snapshot')).players;
  out.push({ start: r.state.pending.kind, lp: lp(snap), overlay: snap[0].mzone[2]?.overlay ?? null, szone: snap[1].szone.map((c) => c?.code ?? null) });
  for (let i = 0; i < 60 && !r.state.ended; i++) {
    const p = r.state.pending;
    let answer = null;
    if (p.kind === 'idle') answer = p.toBattle ? { action: 'battle' } : { action: 'end' };
    else if (p.kind === 'battle') answer = p.attackable.length ? { action: 'attack', index: 0 } : { action: 'end' };
    else if (p.kind === 'chain') answer = { index: p.forced ? 0 : -1 };
    r = answer ? await b.call('respond', { answer }) : await b.call('advance', { answerFirst: true });
    out.push({ step: i, kind: p.kind, answer, status: r.status, lp: lp((await b.call('snapshot')).players) });
  }
  out.push({ ended: !!r.state.ended, winner: r.state.winner ?? null });
  b.close();
};

// Forks with another course: `decks` (the Main Decks in another order) and `seed` (other random
// numbers). The helpers: a Deck as the engine has it, in draw order; a permutation; a card played.
const DECK = 1;
async function deckOf(b, player, session) {
  const n = (await b.call('snapshot', {}, session)).players[player].deckCount;
  const requests = Array.from({ length: n }, (_, i) => ({ type: 'query', name: 'fieldCard', args: { ctrl: player, loc: DECK, seq: n - 1 - i } }));
  const cards = (await b.call('batch', { requests }, session)).results.map((r) => r.result.value);
  if (cards.some((c, i) => c.seq !== n - 1 - i || c.ctrl !== player || c.loc !== DECK)) throw new Error('a card of the Deck does not know its place');
  return cards.map((c) => c.code);
}
const shuffled = (n, seed) => {
  const rand = rng(seed);
  const out = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
};
// The Deck `before` (in draw order) in the order `order` (its seq numbers, in draw order).
const inOrder = (before, order) => order.map((seq) => before[before.length - 1 - seq]);
// Activates `code` and answers what follows with the defaults, up to the next Main Phase prompt.
async function use(b, code, session, hints) {
  let st = (await b.call('state', {}, session)).state;
  let used = false;
  for (let i = 0; i < 40 && !st.ended && !(used && st.pending.kind === 'idle'); i++) {
    const p = st.pending;
    const answer = p.kind === 'idle' ? { action: 'activate', index: p.activatable.findIndex((a) => a.code === code) } : p.kind === 'chain' ? { index: p.forced ? 0 : -1 } : null;
    used ||= p.kind === 'idle';
    st = (answer ? await b.call('respond', { answer, hints }, session) : await b.call('advance', { answerFirst: true, hints }, session)).state;
  }
  return st;
}
const refusal = async (promise) => { try { await promise; return 'ok'; } catch (e) { return e.code; } };
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const hand = (codes) => codes.map((code) => ({ code, loc: 2, seq: 0, pos: 10 }));
const ten = [5053103, 89631139, 423705, 46986414, 69140098, 40640057, 70781052, 26202165, 2460565, 6480253];

scenarios.forkDecks = async (out) => {
  const b = startBridge();
  await b.readyP;
  await b.call('init', {
    seed: 4,
    players: [
      { startingHand: 0, main: ten, extra: [1861629, 1861629, 1861629], board: [...hand([55144522, 32807846, 49140998, 84211599, 85852291, 31305911]), { code: 85087012, loc: 4, seq: 0, pos: 1 }] },
      { startingHand: 0, main: ten.slice(0, 7) },
    ],
  });
  const before = [await deckOf(b, 0), await deckOf(b, 1)];
  const orders = [shuffled(10, 1), shuffled(7, 2)];
  const want = before.map((d, p) => inOrder(d, orders[p]));
  const made = await b.call('fork', { decks: orders });
  const f = made.session;
  out.push({ made, asGiven: same(before, [ten, ten.slice(0, 7)]), order: want[0], inOrder: same([await deckOf(b, 0, f), await deckOf(b, 1, f)], want), duel: same([await deckOf(b, 0), await deckOf(b, 1)], before) });
  const hands = async (s) => (await b.call('snapshot', {}, s)).players.map((p) => p.hand.map((c) => c.code));
  const grave = async (s) => (await b.call('snapshot', {}, s)).players[0].grave.map((c) => c.code);

  // One Deck only; the order that changes nothing.
  const one = await b.call('fork', { decks: [null, orders[1]] });
  const none = await b.call('fork', { decks: [[...Array(10).keys()].reverse(), null] });
  out.push({ one: same([await deckOf(b, 0, one.session), await deckOf(b, 1, one.session)], [before[0], want[1]]), none: same(await deckOf(b, 0, none.session), before[0]) });

  // Each player draws from the top: Pot of Greed (2), then the other player's Draw Phase.
  const draws = (await b.call('fork', {}, f)).session;
  await use(b, 55144522, draws);
  const drawn = (await hands(draws))[0].slice(-2);
  let st = (await b.call('state', {}, draws)).state;
  while (!st.ended && st.turn < 2) st = (await b.call('respond', { answer: st.pending.kind === 'idle' ? { action: 'end' } : { index: -1 } }, draws)).state;
  out.push({ drawn, first: same(drawn, want[0].slice(0, 2)), opponent: same((await hands(draws))[1], want[1].slice(0, 1)), left: same(await deckOf(b, 0, draws), want[0].slice(2)) });

  // A cost that sends the top 3 (Card Trooper), then a card put back on top (A Feather of the Phoenix).
  const mill = (await b.call('fork', {}, f)).session;
  await use(b, 85087012, mill);
  out.push({ milled: same(await grave(mill), want[0].slice(0, 3)), left: same(await deckOf(b, 0, mill), want[0].slice(3)) });
  await use(b, 49140998, mill);
  const top = await deckOf(b, 0, mill);
  out.push({ onTop: top[0], under: same(top.slice(1), want[0].slice(3)), gone: !(await grave(mill)).includes(top[0]) });

  // A search (Reinforcement of the Army), then the shuffle: the parent's random numbers in another Deck.
  const search = (await b.call('fork', {}, f)).session;
  await use(b, 32807846, search);
  const found = (await hands(search))[0].find((c) => ten.includes(c));
  const rest = await deckOf(b, 0, search);
  out.push({ found, inDeck: rest.includes(found), sameCards: same([...rest, found].sort(), [...ten].sort()), shuffled: rest });

  // The top 3 looked at, one taken, the others put on the bottom (Pot of Prosperity).
  const bottom = (await b.call('fork', {}, f)).session;
  await use(b, 84211599, bottom);
  const taken = (await hands(bottom))[0].find((c) => want[0].slice(0, 3).includes(c));
  const after = await deckOf(b, 0, bottom);
  out.push({ taken, above: same(after.slice(0, 7), want[0].slice(3)), bottom: after.slice(7), theOthers: same([...after.slice(7), taken].sort(), want[0].slice(0, 3).sort()) });

  // A fork of the fork puts it in an order of its own; the two above it keep theirs.
  const again = shuffled(10, 3);
  const nested = await b.call('fork', { decks: [again, null] }, f);
  const detached = await b.call('fork', { decks: [again, null], detach: true }, f);
  out.push({ nested, detached, order: same(await deckOf(b, 0, nested.session), inOrder(want[0], again)) && same(await deckOf(b, 0, detached.session), inOrder(want[0], again)),
    above: same(await deckOf(b, 0, f), want[0]) && same(await deckOf(b, 0), before[0]) });

  // The duel plays on as one that was never forked.
  const twin = startBridge();
  await twin.readyP;
  await twin.call('init', { seed: 4, players: [
    { startingHand: 0, main: ten, extra: [1861629, 1861629, 1861629], board: [...hand([55144522, 32807846, 49140998, 84211599, 85852291, 31305911]), { code: 85087012, loc: 4, seq: 0, pos: 1 }] },
    { startingHand: 0, main: ten.slice(0, 7) },
  ] });
  const lines = [[], []];
  for (const [i, x] of [b, twin].entries()) {
    await use(x, 32807846);
    await use(x, 85852291);
    await play(x, lines[i], { seed: 8, maxSteps: 60, maxTurn: 6 });
    lines[i].push(await deckOf(x, 0), await deckOf(x, 1), (await x.call('snapshot')).players);
  }
  out.push({ untouched: same(lines[0], lines[1]) });
  twin.close();
  b.close();

  // Decks of no card and of one card.
  const small = startBridge();
  await small.readyP;
  await small.call('init', { players: [{ startingHand: 0, main: [] }, { startingHand: 0, main: [5053103] }] });
  const s = await small.call('fork', { decks: [[], [0]], seed: 9 });
  st = (await small.call('respond', { answer: { action: 'end' } }, s.session)).state;
  while (!st.ended && st.turn < 2) st = (await small.call('respond', { answer: { index: -1 } }, s.session)).state;
  out.push({ small: s.applied, drawn: (await small.call('snapshot', {}, s.session)).players[1].hand.map((c) => c.code), left: await deckOf(small, 1, s.session),
    refused: [await refusal(small.call('fork', { decks: [[0], null] })), await refusal(small.call('fork', { decks: [null, []] })), await refusal(small.call('fork', { decks: [null, [1]] }))] });
  small.close();
};

// A Deck put in another order in a fork, and a duel that started with that order: with the same
// seed, whole games are the same, move by move.
scenarios.forkDecksPlay = async (out) => {
  let games = 0, steps = 0;
  for (let n = 1; n <= 12; n++) {
    const mains = [decks.spellcasters.main, decks.classic.main];
    // The first 5 cards are the hand drawn at the start: the rest changes places.
    const orders = mains.map((m, p) => shuffled(m.length - 5, 2 * n + p));
    const other = mains.map((m, p) => [...m.slice(0, 5), ...inOrder(m.slice(5), orders[p])]);
    const results = [];
    for (const [main, fields] of [[mains, { decks: orders, seed: n }], [other, { seed: n }]]) {
      const b = startBridge();
      await b.readyP;
      await b.call('init', { seed: 40, players: [{ main: main[0], extra: decks.spellcasters.extra }, { main: main[1], extra: decks.classic.extra }] });
      const { session } = await b.call('fork', fields);
      const lines = [];
      await play(b, lines, { seed: n, maxSteps: 150, maxTurn: 10, session });
      steps += lines.length;
      lines.push(await deckOf(b, 0, session), await deckOf(b, 1, session), (await b.call('snapshot', {}, session)).players);
      results.push(lines);
      b.close();
    }
    if (same(...results)) games++;
  }
  out.push({ played: 12, same: games, manySteps: steps > 600 });
};

// A coin (Cup of Ace), a die (Sixth Sense) and a shuffle (Magical Mallet).
scenarios.forkSeed = async (out) => {
  const results = {};
  const b = startBridge(null, { onEvent: (e, session = 'duel') => { (results[session] ??= []).push(...e.results); } });
  await b.readyP;
  await b.call('init', {
    seed: 6, events: { subscribe: ['tossCoin', 'tossDice'] },
    players: [
      { startingHand: 0, main: [...ten, ...ten, ...ten], board: [...hand([37812118, 85852291, 31305911]), { code: 3280747, loc: 8, seq: 0, pos: 10 }] },
      { startingHand: 0, main: ten },
    ],
  });
  const course = async (session) => {
    for (const code of [37812118, 3280747, 85852291]) await use(b, code, session);
    const [coin, die] = results[session ?? 'duel'];
    return { coin, die, deck: await deckOf(b, 0, session) };
  };
  const fork = async (fields, from) => (await b.call('fork', fields, from)).session;
  const plain = await fork({});
  const root = await fork({ seed: 1000, detach: true, rewind: true });
  const seeds = [];
  let again = 0, inRewind = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const c = await course(await fork({ seed }));
    seeds.push(c);
    if (same(c, await course(await fork({ seed })))) again++;
    if (same(c, await course(await fork({ seed, detach: true, rewind: true })))) inRewind++;
  }
  const kinds = (key) => new Set(seeds.map((c) => JSON.stringify(c[key]))).size;
  out.push({ first: seeds[0], seeds: 12, coins: kinds('coin'), dice: kinds('die'), decks: kinds('deck'), again, inRewind });
  out.push({ words: same(await course(await fork({ seed: [1, 2, 3, 4] })), await course(await fork({ seed: [1, 2, 3, 4] }))), made: await b.call('fork', { seed: [1, 2, 3, 4] }) });
  // Forks of a fork go on with its random numbers; a seed of their own starts others.
  const f = await fork({ seed: 3 });
  out.push({ child: same(await course(await fork({}, f)), seeds[2]), ownSeed: same(await course(await fork({ seed: 5 }, f)), seeds[4]) });
  // The states of a rewind fork have its random numbers.
  const wanted = await course(await fork({ seed: 1000 }));
  out.push({ states: [same(await course(await fork({ detach: true }, root)), wanted), same(await course(await fork({ detach: true }, root)), wanted), same(await course(root), wanted)] });
  // The duel has its own still, like a fork made before all the others.
  out.push({ duel: same(await course(), await course(plain)) });
  b.close();
};

// `decks` with `rewind`: every state of the fork has the order, as an ordinary fork has.
scenarios.forkDecksRewind = async (out) => {
  const b = startBridge();
  await b.readyP;
  const mains = [decks.classic.main, decks.spellcasters.main];
  await b.call('init', { seed: 3, players: [{ main: mains[0], extra: decks.classic.extra }, { main: mains[1], extra: decks.spellcasters.extra }] });
  const fields = { decks: mains.map((m, p) => shuffled(m.length - 5, 50 + p)), seed: 77 };
  const made = await b.call('fork', { ...fields, detach: true, rewind: true });
  const root = made.session;
  const plain = (await b.call('fork', fields)).session;
  const all = async (s) => [await deckOf(b, 0, s), await deckOf(b, 1, s), (await b.call('snapshot', {}, s)).players];
  const start = await all(root);
  let equal = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const lines = [[], []];
    for (const [i, from] of [root, plain].entries()) {
      const s = (await b.call('fork', { detach: true }, from)).session;
      lines[i].push(await all(s));
      await play(b, lines[i], { seed, maxSteps: 40, maxTurn: 6, session: s });
      lines[i].push(await all(s));
      await b.call('destroy', {}, s);
    }
    if (same(...lines) && same(lines[0][0], start)) equal++;
  }
  out.push({ made, order: same(start.slice(0, 2), mains.map((m, p) => inOrder(m.slice(5), fields.decks[p]))), lines: 10, equal, back: same(await all(root), start) });
  const refused = [];
  for (const more of [{ decks: fields.decks }, { seed: 1 }]) refused.push(await refusal(b.call('fork', { detach: true, ...more }, root)));
  out.push({ optionsInOne: refused, nullIsNone: await refusal(b.call('fork', { detach: true, seed: null, decks: null }, root)), duel: same(await deckOf(b, 0), mains[0].slice(5)) });
  b.close();
};

// When a Deck may take another order: between effects, whatever the prompt, but not in the middle
// of one. A seed is taken at any prompt.
scenarios.forkDecksPrompts = async (out) => {
  const b = startBridge();
  await b.readyP;
  const init = async (codes, mine = ten, board = [], theirs = [], more = {}) => (await b.call('init', { seed: 2, ...more, players: [
    { startingHand: 0, main: mine, board: [...hand(codes), ...board] }, { startingHand: 0, main: ten, board: theirs },
  ] })).state;
  const orders = [shuffled(10, 9), shuffled(10, 10)];
  const codes = async () => ({ mine: await refusal(b.call('fork', { decks: [orders[0], null] })), theirs: await refusal(b.call('fork', { decks: [null, orders[1]] })), seed: await refusal(b.call('fork', { seed: 1 })) });
  const hints = { hold: [0], autorespond: true };
  // On to a prompt of `kind`: chain windows passed, the zone of a Spell by default.
  const until = async (kind, st, session) => {
    for (let i = 0; i < 20 && st.pending.kind !== kind; i++) {
      if (st.pending.kind === 'place') await b.call('autoAnswer', {}, session);
      st = (st.pending.kind === 'place' ? await b.call('process', {}, session) : await b.call('respond', { answer: { index: -1 }, hints }, session)).state;
    }
    return st;
  };
  const activate = async (st, code) => (await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === code) }, hints })).state;

  // A search in the Deck, the top cards looked at, a target chosen: in the middle of an effect.
  for (const [code, mine] of [[32807846, ten], [98645731, ten], [5318639, ten]]) {
    let st = await init([code], mine, code === 5318639 ? [{ code: 44095762, loc: 8, seq: 0, pos: 10 }] : [], code === 5318639 ? [{ code: 44095762, loc: 8, seq: 1, pos: 10 }] : []);
    st = await until('card', await activate(st, code));
    out.push({ code, kind: st.pending.kind, loc: [...new Set(st.pending.candidates.map((c) => c.loc))], ...(await codes()) });
  }

  // The zone of a Normal Summon: no effect is at work.
  let st = await init([5053103]);
  st = (await b.call('respond', { answer: { action: 'summon', index: 0 }, hints })).state;
  out.push({ kind: st.pending.kind, ...(await codes()) });

  // A chain window with a search waiting on the chain: it finds its card in the new order.
  st = await init([32807846], ten, [], [{ code: 5318639, loc: 8, seq: 0, pos: 10 }, { code: 44095762, loc: 8, seq: 1, pos: 10 }]);
  st = await until('idle', st); // the opponent's window before the Main Phase
  st = await until('chain', await activate(st, 32807846));
  const window = { kind: st.pending.kind, player: st.pending.player, chain: st.chain.length };
  const f = (await b.call('fork', { decks: orders })).session;
  const fs = await until('card', (await b.call('state', {}, f)).state, f);
  const deck = inOrder(ten, orders[0]);
  out.push({ ...window, candidates: fs.pending.candidates.map((c) => c.code), places: fs.pending.candidates.every((c) => deck[9 - c.seq] === c.code) });

  // An effect that is activated in the Deck: the prompt lists a card of player 0's, none of player 1's.
  st = await init([], ten, [], [], { scriptDirs: [path.join(here, '../fixtures/scripts-deck'), '', 'official'] });
  out.push({ kind: st.pending.kind, listed: st.pending.activatable.map((a) => ({ code: a.code, loc: a.loc })), ...(await codes()) });

  // A Main Phase prompt that lists monsters in the Deck (Familiar-Possessed - Wynn and - Hiita): the
  // list says where each one is now, and an answer means the same card.
  const wynns = [...ten.slice(0, 4), 31764353, ...ten.slice(4, 8), 4376658];
  st = await init([], wynns, [37744402, 37744402, 759393, 759393].map((code, seq) => ({ code, loc: 4, seq, pos: 1 })));
  const listed = (x) => x.pending.spSummon.map((c) => ({ code: c.code, loc: c.loc, seq: c.seq }));
  const w = (await b.call('fork', { decks: orders })).session;
  const ws = (await b.call('state', {}, w)).state;
  const moved = inOrder(wynns, orders[0]);
  const { raw: r1, spSummon: s1, ...others } = st.pending;
  const { raw: r2, spSummon: s2, ...others2 } = ws.pending;
  out.push({ before: listed(st), after: listed(ws), there: s2.every((c) => moved[9 - c.seq] === c.code), othersSame: same(others, others2), rawLength: r1.length === r2.length, duel: same(st, (await b.call('state')).state) });
  let i = 0;
  let end = (await b.call('respond', { answer: { action: 'spsummon', index: 1 } }, w)).state;
  while (end.pending.kind !== 'idle' && i++ < 20) end = (await b.call('respond', { answer: { index: end.pending.forced ? 0 : -1 } }, w)).state;
  const summoned = s2[1].code;
  out.push({ summoned: (await b.call('snapshot', {}, w)).players[0].mzone.filter(Boolean).map((c) => c.code).includes(summoned), left: same((await deckOf(b, 0, w)).sort(), wynns.filter((c) => c !== summoned).sort()) });

  // A Deck that is still to be shuffled by the game: a monster destroyed in battle went back to it, and
  // the zone of a monster whose control changes is asked before the shuffle. The order given is kept.
  st = await init([], ten.filter((c) => c !== 40640057), [{ code: 40640057, loc: 4, seq: 0, pos: 1 }], [{ code: 89631139, loc: 4, seq: 1, pos: 1 }, { code: 5053103, loc: 4, seq: 2, pos: 1 }],
    { attackFirstTurn: true, scriptDirs: [path.join(here, '../fixtures/scripts-return'), '', 'official'] });
  const both = { hold: [0, 1] };
  for (let i = 0; i < 40 && !((await deckOf(b, 0)).length === 10 && st.pending.kind === 'place'); i++) {
    const p = st.pending;
    if (p.kind === 'idle') st = (await b.call('respond', { answer: { action: 'battle' }, hints: both })).state;
    else if (p.kind === 'battle') st = (await b.call('respond', { answer: { action: 'attack', index: p.attackable.findIndex((c) => c.code === 40640057) }, hints: both })).state;
    else if (p.kind === 'chain') st = (await b.call('respond', { answer: { index: -1 }, hints: both })).state;
    else if (p.kind === 'card') st = (await b.call('respond', { answer: { indices: [p.candidates.findIndex((c) => c.code === 89631139)] }, hints: both })).state;
    else { await b.call('autoAnswer'); st = (await b.call('process')).state; }
  }
  const due = await deckOf(b, 0);
  const d = (await b.call('fork', { decks: [orders[0], null] })).session;
  const ended = {};
  for (const session of [d, undefined]) { await b.call('autoAnswer', {}, session); await b.call('process', {}, session); ended[session ? 'fork' : 'duel'] = await deckOf(b, 0, session); }
  out.push({ kind: st.pending.kind, player: st.pending.player, size: due.length, kept: same(ended.fork, inOrder(due, orders[0])), duelShuffled: !same(ended.duel, due) });
  b.close();
};

// The other player's hand and Set cards, by place.
const setCards = (list) => list.map((c) => c && c.position & 10 ? c.code : null);
const hidden = async (b, player, session) => { const p = (await b.call('snapshot', {}, session)).players[player]; return { hand: p.hand.map((c) => c.code), mzone: setCards(p.mzone), szone: setCards(p.szone) }; };
const everything = async (b, session) => [(await b.call('state', {}, session)).state, (await b.call('snapshot', {}, session)).players, await deckOf(b, 0, session), await deckOf(b, 1, session)];
const at = (ctrl, loc, seq, code) => ({ ctrl, loc, seq, code });
// Past the windows before the Main Phase.
const toIdle = async (b) => { let st = (await b.call('state')).state; while (st.pending.kind !== 'idle') st = (await b.call('respond', { answer: { index: -1 } })).state; return st; };
const chainList = (st) => (st.pending.kind === 'chain' ? st.pending.activatable.map((a) => ({ code: a.code, loc: a.loc, seq: a.seq })) : st.pending.kind);

// Other cards in the hand and the Set places of the player who is not asked.
scenarios.forkCards = async (out) => {
  const b = startBridge();
  await b.readyP;
  const mirrorForce = 44095762, jarOfGreed = 83968380, sevenTools = 3819470, manEater = 54652250, necrovalley = 47355498, yami = 59197169;
  const main = [mirrorForce, sevenTools, manEater, necrovalley, 46986414, 46986414, 5053103];
  const board = [...hand([89631139, 423705]), { code: jarOfGreed, loc: 8, seq: 2, pos: 10 }, { code: 70781052, loc: 4, seq: 1, pos: 8 }, { code: yami, loc: 8, seq: 5, pos: 10 }];
  await b.call('init', { seed: 3, attackFirstTurn: true, players: [{ startingHand: 0, main: ten, board: [{ code: 5053103, loc: 4, seq: 0, pos: 1 }] }, { startingHand: 0, main, board }] });
  await toIdle(b);
  const before = await everything(b);
  const cards = [at(1, 2, 0, 46986414), at(1, 8, 2, mirrorForce), at(1, 4, 1, manEater), at(1, 8, 5, necrovalley)];
  const made = await b.call('fork', { cards });
  const f = made.session;
  out.push({ made, was: await hidden(b, 1), is: await hidden(b, 1, f), deck: await deckOf(b, 1, f) });
  const all = async (s) => { const h = await hidden(b, 1, s); return [...h.hand, ...h.mzone, ...h.szone, ...await deckOf(b, 1, s)].filter(Boolean).sort(); };
  out.push({ sameCards: same(await all(f), await all()), samePrompt: same((await b.call('state', {}, f)).state, before[0]), duel: same(await everything(b), before) });

  // Between the places alone; a card that is there already; both copies of a card.
  const among = await b.call('fork', { cards: [at(1, 2, 0, 423705), at(1, 2, 1, 89631139), at(1, 8, 2, jarOfGreed)] });
  out.push({ among: await hidden(b, 1, among.session), deck: same(await deckOf(b, 1, among.session), before[3]) });
  const both = await b.call('fork', { cards: [at(1, 2, 0, 46986414), at(1, 2, 1, 46986414)] });
  out.push({ both: await hidden(b, 1, both.session), third: await refusal(b.call('fork', { cards: [at(1, 2, 0, 46986414), at(1, 2, 1, 46986414), at(1, 4, 1, 46986414)] })) });

  // The attack is answered with the card that is Set there now.
  for (const session of [undefined, f]) {
    const s = (await b.call('fork', {}, session)).session;
    const go = async (answer) => (await b.call('respond', { answer }, s)).state;
    let st = await go({ action: 'battle' });
    while (st.pending.kind === 'chain') st = await go({ index: -1 });
    st = await go({ action: 'attack', index: 0 });
    const seen = [];
    for (let i = 0; i < 12 && !st.ended && st.pending.kind === 'chain'; i++) {
      if (st.pending.player === 1 && st.pending.activatable.length) seen.push(chainList(st));
      const index = st.pending.player === 1 ? st.pending.activatable.findIndex((a) => a.code === mirrorForce) : -1;
      st = await go({ index });
    }
    out.push({ exchanged: session === f, answers: seen, attacker: (await b.call('snapshot', {}, s)).players[0].mzone[0]?.code ?? null });
  }

  // With the other options, detached, rewound, and in a fork of a fork.
  const n = main.length, order = shuffled(n, 4);
  const deck = await deckOf(b, 1, f), withDecks = { cards, decks: [null, order], seed: 5 };
  const forms = [await b.call('fork', withDecks), await b.call('fork', { ...withDecks, detach: true }), await b.call('fork', { ...withDecks, detach: true, rewind: true })];
  const root = forms[2].session;
  const states = [(await b.call('fork', { detach: true }, root)).session, (await b.call('fork', { detach: true }, root)).session, root];
  const lines = [];
  for (const s of [forms[0].session, forms[1].session, ...states]) {
    const line = [await hidden(b, 1, s), same(await deckOf(b, 1, s), inOrder(deck, order))];
    await play(b, line, { seed: 6, maxSteps: 60, session: s });
    lines.push([...line, ...await everything(b, s)]);
  }
  const nested = await b.call('fork', { cards: [at(1, 8, 2, sevenTools)] }, f);
  out.push({ forms: forms.map((x) => x.applied), cards: same(lines[0][0], await hidden(b, 1, f)), order: lines[0][1], same: lines.map((l) => same(l, lines[0])), inOne: await refusal(b.call('fork', { detach: true, cards }, root)),
    nested: { ...nested, szone: (await hidden(b, 1, nested.session)).szone }, above: (await hidden(b, 1, f)).szone, duel: same(await everything(b), before) });

  // "Set this turn" belongs to the place: a Trap that comes there waits as well, one in another place does not.
  await b.call('init', { seed: 3, players: [{ startingHand: 0, main: [...hand([423705]).map((c) => c.code), jarOfGreed, ...ten], board: [...hand([sevenTools]), { code: 423705, loc: 8, seq: 0, pos: 10 }] }, { startingHand: 0, main: ten }] });
  const windows = async (session, st) => {
    const seen = {};
    for (let i = 0; i < 30 && st.turn < 3; i++) {
      if (st.pending.kind === 'chain' && st.pending.player === 0) for (const a of st.pending.activatable) (seen[st.turn] ??= new Set()).add(`${a.code} at ${a.loc}/${a.seq}`);
      const p = st.pending;
      st = (p.kind === 'idle' || p.kind === 'chain' ? await b.call('respond', { answer: p.kind === 'idle' ? { action: 'end' } : { index: -1 } }, session) : await b.call('advance', { answerFirst: true }, session)).state;
    }
    return Object.fromEntries(Object.entries(seen).map(([turn, set]) => [turn, [...set].sort()]));
  };
  let st = await toIdle(b);
  st = (await b.call('respond', { answer: { action: 'sset', index: 0 } })).state;
  while (st.pending.player !== 1) st = (await b.call('respond', { answer: { index: -1 } })).state;
  const szone = (await hidden(b, 0)).szone;
  const fresh = szone.findIndex((c, seq) => c && seq !== 0);
  const inFresh = (await b.call('fork', { cards: [at(0, 8, fresh, jarOfGreed)] })).session, inOld = (await b.call('fork', { cards: [at(0, 8, 0, jarOfGreed)] })).session;
  out.push({ kind: st.pending.kind, szone, fresh, inFresh: await windows(inFresh, st), inOld: await windows(inOld, st) });
  b.close();
};

// Cards exchanged in a fork, and a duel that started with them there: the same choices, by place,
// give the same game. The lists of a prompt may have another order, so choices are made by place.
scenarios.forkCardsPlay = async (out) => {
  const place = (c) => `${c.ctrl}/${c.loc}/${c.seq}/${c.desc ?? ''}`;
  const choices = (p) => {
    const list = [];
    const add = (action, cards) => cards.forEach((c, index) => list.push({ key: `${action} ${place(c)}`, answer: { ...(action ? { action } : {}), index } }));
    if (p.kind === 'idle') for (const [action, cards] of Object.entries({ summon: p.summonable, spsummon: p.spSummon, mset: p.mset, sset: p.sset, activate: p.activatable, repos: p.reposition })) add(action, cards);
    if (p.kind === 'battle') { add('attack', p.attackable); add('activate', p.activatable); }
    if (p.toBattle) list.push({ key: 'battle', answer: { action: 'battle' } });
    if (p.kind === 'chain') { add('', p.activatable); if (!p.forced) list.push({ key: '-', answer: { index: -1 } }); }
    if (p.toEnd) list.push({ key: 'end', answer: { action: 'end' } });
    if (p.kind === 'card') {
      const cards = p.candidates.map((c, i) => ({ key: place(c), i })).sort((x, y) => (x.key < y.key ? -1 : 1)).slice(0, Math.max(p.min, 1));
      list.push({ key: cards.map((c) => c.key).join(), answer: { indices: cards.map((c) => c.i) } });
    }
    return list.sort((x, y) => (x.key < y.key ? -1 : 1));
  };
  const cards = [...new Set([...decks.classic.main, ...decks.spellcasters.main])];
  const type = new Map();
  const probe = startBridge();
  await probe.readyP;
  await probe.call('init', { players: [{ startingHand: 0, main: cards }, { startingHand: 0, main: ten }] });
  for (const code of cards) type.set(code, (await probe.call('query', { name: 'card', args: { code } })).value.type);
  probe.close();
  const monster = (c) => type.get(c) & 1, trapOrSpell = (c) => type.get(c) & 6 && !(type.get(c) & 0x80000);
  let games = 0, equal = 0, steps = 0, moved = 0;
  for (let n = 1; n <= 30; n++) {
    const mix = shuffled(cards.length, n).map((i) => cards[i]);
    const take = (fits, k) => { const got = mix.filter(fits).slice(0, k); for (const c of got) mix.splice(mix.indexOf(c), 1); return got; };
    const put = ([m, s1, s2, ...h]) => [{ code: m, loc: 4, seq: 2, pos: 8 }, { code: s1, loc: 8, seq: 1, pos: 10 }, { code: s2, loc: 8, seq: 3, pos: 10 }, ...hand(h)];
    const now = [...take(monster, 1), ...take(trapOrSpell, 2), ...take(() => true, 4)], then = [...take(monster, 1), ...take(trapOrSpell, 2), ...take(() => true, 4)];
    // The exchange takes `then` from the Deck; `now` goes to their seats, in the order of the places.
    const start = (there, deck) => ({ seed: n, attackFirstTurn: true, players: [{ main: decks.classic.main }, { startingHand: 0, main: deck, board: put(there) }] });
    const results = [];
    const wanted = [at(1, 4, 2, then[0]), at(1, 8, 1, then[1]), at(1, 8, 3, then[2]), ...then.slice(3).map((c, seq) => at(1, 2, seq, c))];
    for (const exchanged of [true, false]) {
      const b = startBridge();
      await b.readyP;
      await b.call('init', exchanged ? start(now, [...then, ...mix]) : start(then, [...now, ...mix]));
      let st = await toIdle(b);
      let session;
      if (exchanged) { session = (await b.call('fork', { cards: wanted })).session; moved += 2 * wanted.length; }
      const rand = rng(n), lines = [];
      for (let step = 0; step < 120 && !st.ended && st.turn < 9; step++) {
        const list = choices(st.pending);
        const c = list.length && list[Math.floor(rand() * list.length)];
        st = (c ? await b.call('respond', { answer: c.answer, hints: { hold: [0, 1], autorespond: true } }, session) : await b.call('advance', { answerFirst: true, hints: { hold: [0, 1], autorespond: true } }, session)).state;
        lines.push([c.key, st.turn, st.phase, (await b.call('snapshot', {}, session)).players]);
      }
      lines.push(await deckOf(b, 0, session), await deckOf(b, 1, session));
      steps += lines.length;
      results.push(lines);
      b.close();
    }
    games++;
    if (same(...results)) equal++;
  }
  out.push({ games, equal, moved, manySteps: steps > 3000 });
};

// Events, counted uses and applied effects around an exchange, with scripts made for it.
scenarios.forkCardsEffects = async (out) => {
  const b = startBridge();
  await b.readyP;
  const why = async (cards) => { try { await b.call('fork', { cards }); return 'ok'; } catch (e) { return `${e.code}: ${e.message}`; } };
  const [sendSet, noted, once, giver] = [44095762, 5053103, 423705, 70781052];
  const init = (players) => b.call('init', { seed: 3, scriptDirs: [path.join(here, '../fixtures/scripts-cards'), '', 'official'], players: players.map((p) => ({ startingHand: 0, ...p })) });
  const pass = async (st, session, done) => { for (let i = 0; i < 20 && !done(st); i++) st = (await b.call('respond', { answer: { index: -1 } }, session)).state; return st; };
  const asked = (player, code) => (st) => st.pending.player === player && st.pending.kind === 'chain' && st.pending.activatable.some((x) => x.code === code);

  // "The card just Set" is the card that is there now. An effect that is noted at the event cannot come.
  await init([{ main: [noted, 32807846, 46986414], board: hand([85852291, 89631139]) }, { main: ten.slice(6), board: [{ code: sendSet, loc: 8, seq: 0, pos: 10 }] }]);
  await toIdle(b);
  let st = await pass((await b.call('respond', { answer: { action: 'sset', index: 0 } })).state, undefined, asked(1, sendSet));
  const place = (await hidden(b, 0)).szone.findIndex(Boolean);
  out.push({ asked: chainList(st), noted: await why([at(0, 2, 0, noted)]), other: await why([at(0, 2, 0, 46986414)]) });
  const f = (await b.call('fork', { cards: [at(0, 8, place, 32807846)] })).session;
  for (const session of [undefined, f]) {
    const end = (await b.call('respond', { answer: { index: st.pending.activatable.findIndex((x) => x.code === sendSet) } }, session)).state;
    await pass(end, session, (x) => x.pending.kind === 'idle');
    const mine = (await b.call('snapshot', {}, session)).players[0];
    out.push({ exchanged: session === f, grave: mine.grave.map((c) => c.code), szone: mine.szone.filter(Boolean).length });
  }

  // A use that was counted (once per turn) does not go with the card to another place.
  await init([{ main: ten.slice(6) }, { main: ten.slice(6), board: hand([once, 46986414]) }]);
  st = await pass((await b.call('state')).state, undefined, asked(1, once));
  await b.call('respond', { answer: { index: 0 } });
  await toIdle(b);
  const moved = (await b.call('fork', { cards: [at(1, 2, 0, 46986414), at(1, 2, 1, once)] })).session;
  const canUse = {};
  for (const session of [undefined, moved]) {
    st = (await b.call('respond', { answer: { action: 'end' } }, session)).state;
    st = await pass(st, session, (x) => x.turn > 1 || asked(1, once)(x));
    canUse[session ? 'moved' : 'stayed'] = st.turn === 1;
  }
  out.push({ canUse });

  // What the place says of its card: drawn, in turn 2, the newest card. The card noted at the event may leave.
  await init([{ main: ten.slice(6) }, { main: [89631139, 13039848, 46986414] }]);
  st = await toIdle(b);
  st = (await b.call('respond', { answer: { action: 'end' } })).state;
  st = await pass(st, undefined, (x) => x.turn === 2 && x.pending.player === 0);
  const asks = async (session) => { const x = await pass((await b.call('state', {}, session)).state, session, (y) => y.pending.player === 1); return x.pending.kind === 'chain' || x.pending.kind === 'idle' ? x.pending.activatable.map((a) => `${a.code} ${a.desc}`) : x.pending.kind; };
  out.push({ hand: (await hidden(b, 1)).hand, place: await asks((await b.call('fork', { cards: [at(1, 2, 0, 13039848)] })).session) });
  await init([{ main: [32807846, 46986414], board: hand([noted, 85852291]) }, { main: ten.slice(6), board: [{ code: sendSet, loc: 8, seq: 0, pos: 10 }] }]);
  await toIdle(b);
  await pass((await b.call('respond', { answer: { action: 'sset', index: 0 } })).state, undefined, asked(1, sendSet));
  const without = (await b.call('fork', { cards: [at(0, 2, 0, 46986414)] })).session;
  out.push({ leaves: (await hidden(b, 0, without)).hand, had: (await hidden(b, 0)).hand });

  // An effect that a card on the field gives to cards in the hand goes with the place.
  await init([{ main: ten.slice(6) }, { main: [46986414, 5318639], board: [{ code: 70095154, loc: 4, seq: 0, pos: 1 }, ...hand([89631139, 46986414])] }]);
  await toIdle(b);
  const inHand = async (session) => { const x = await pass((await b.call('respond', { answer: { action: 'end' } }, session)).state, session, (y) => y.turn > 1 || (y.pending.player === 1 && y.pending.activatable?.length)); return x.turn > 1 ? [] : x.pending.activatable.map((a) => a.seq); };
  const more = (await b.call('fork', { cards: [at(1, 2, 0, 46986414)] })).session, fewer = (await b.call('fork', { cards: [at(1, 2, 1, 5318639)] })).session;
  out.push({ given: { more: await inHand(more), fewer: await inHand(fewer), duel: await inHand() } });

  // A Set card tied to a link without being its target.
  await init([{ main: ten.slice(6), board: hand([32807846]) }, { main: [44095762, 83968380], board: [{ code: 83968380, loc: 8, seq: 2, pos: 10 }, { code: 83968380, loc: 8, seq: 3, pos: 10 }] }]);
  await toIdle(b);
  st = await pass((await b.call('respond', { answer: { action: 'activate', index: 0 } })).state, undefined, (x) => x.pending.player === 0 && x.chain.length === 1);
  out.push({ kind: st.pending.kind, tied: await why([at(1, 8, 2, sendSet)]), free: await why([at(1, 8, 3, sendSet)]) });

  // An effect applied to a card, a card of the other player: these stay.
  await init([{ main: ten.slice(6), board: [{ code: giver, loc: 4, seq: 0, pos: 1 }, { code: 89631139, loc: 4, seq: 1, pos: 8 }] }, { main: [46986414, 46986414], board: hand([26202165, 6480253]) }]);
  await toIdle(b);
  const start = [await why([at(1, 2, 0, 46986414)]), await why([at(1, 2, 1, 46986414)])];
  st = (await b.call('respond', { answer: { action: 'activate', index: 0 } })).state;
  for (let i = 0; i < 20 && st.pending.kind !== 'idle'; i++) st = (st.pending.kind === 'chain' ? await b.call('respond', { answer: { index: -1 } }) : await b.call('advance', { answerFirst: true })).state;
  const given = (await hidden(b, 1)).mzone.findIndex(Boolean);
  out.push({ start, applied: await why([at(1, 2, 0, 46986414)]), other: await why([at(1, 2, 1, 46986414)]), given: await why([at(1, 4, given, 46986414)]), comes: await why([at(1, 2, 1, 26202165), at(1, 2, 0, 6480253)]) });
  b.close();
};

// Windows in which more depends on the place: a link that will destroy the card, an attack that goes on,
// a Continuous Trap turned face-up. Each is compared with a duel that started with the card there.
scenarios.forkCardsWindows = async (out) => {
  const cases = {
    // Heavy Storm; Starlight Road counts the cards of its player that will be destroyed.
    destroy: { owner: 0, place: [8, 1], from: 32807846, to: 83968380, board: [{ code: 58120309, loc: 8, seq: 0, pos: 10 }, ...hand([19613556])], other: [{ code: 83968380, loc: 8, seq: 0, pos: 10 }], use: 19613556 },
    // The attack on one Set monster while another is exchanged: no new choice of a target.
    attack: { place: [4, 3], from: 70781052, to: 5053103, board: [{ code: 13039848, loc: 4, seq: 1, pos: 8 }], other: [{ code: 89631139, loc: 4, seq: 0, pos: 1 }], attack: 13039848 },
    // Electromagnetic Shield destroys itself when an Attack Position monster is there.
    flip: { place: [8, 1], from: 83968380, to: 91107093, board: [{ code: 5053103, loc: 4, seq: 1, pos: 1 }], other: [], chosen: 91107093 },
  };
  const hints = { hold: [0, 1], autorespond: true };
  for (const [name, c] of Object.entries(cases)) {
    const lines = [];
    for (const exchanged of [true, false]) {
      const b = startBridge();
      await b.readyP;
      const there = { code: exchanged ? c.from : c.to, loc: c.place[0], seq: c.place[1], pos: c.place[0] === 4 ? 8 : 10 };
      const owner = c.owner ?? 1;
      const players = [{ startingHand: 0, main: [exchanged ? c.to : c.from, ...ten.slice(6)], board: [...c.board, there] }, { startingHand: 0, main: ten, board: c.other }];
      await b.call('init', { seed: 5, attackFirstTurn: true, players: owner ? players.reverse() : players });
      let st = await toIdle(b), session;
      const swap = async () => { if (exchanged) session = (await b.call('fork', { cards: [at(owner, ...c.place, c.to)] })).session; };
      const go = async (answer) => { st = (await b.call('respond', { answer, hints }, session)).state; };
      if (c.use) {
        await go({ action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === c.use) });
        while (st.pending.player !== 1 - owner || st.pending.kind !== 'chain') { await b.call('autoAnswer', {}, session); st = (await b.call('process', {}, session)).state; }
      }
      if (c.attack) {
        await go({ action: 'battle' });
        while (st.pending.kind !== 'battle') await go({ index: -1 });
        await go({ action: 'attack', index: 0 });
        while (st.pending.kind === 'card') await go({ indices: [st.pending.candidates.findIndex((x) => x.code === c.attack)] });
        while (st.pending.player !== 0) await go({ index: -1 });
      }
      await swap();
      if (!c.use && !c.attack) await go({ action: 'end' });
      const seen = [];
      for (let i = 0; i < 30 && !st.ended && st.turn < 3; i++) {
        const p = st.pending;
        seen.push([p.kind, p.player, (p.activatable ?? []).map((a) => a.code).sort(), (await b.call('snapshot', {}, session)).players]);
        const index = c.chosen ? (p.activatable ?? []).findIndex((a) => a.code === c.chosen) : -1;
        if (p.kind === 'idle' || p.kind === 'battle') await go(index >= 0 ? { action: 'activate', index } : { action: 'end' });
        else if (p.kind === 'chain') await go({ index });
        else { await b.call('autoAnswer', {}, session); st = (await b.call('process', {}, session)).state; }
      }
      lines.push(seen);
      b.close();
    }
    out.push({ name, prompts: lines[0].map(([kind, player, list]) => `${kind} ${player} ${list.join()}`), same: same(...lines) });
  }
};

// `cards` that cannot be: an error each, no process, and the duel as before.
scenarios.forkCardsRefused = async (out) => {
  const b = startBridge(null, { openFiles: 32 });
  await b.readyP;
  const why = async (fields, session) => { try { await b.call('fork', fields, session); return 'ok'; } catch (e) { return `${e.code}: ${e.message}`; } };
  out.push({ noDuel: await refusal(b.call('fork', { cards: [at(1, 2, 0, 1)] })) });
  const board = [...hand([89631139, 5318639]), { code: 44095762, loc: 8, seq: 2, pos: 10 }, { code: 70781052, loc: 4, seq: 1, pos: 8 }, { code: 26202165, loc: 4, seq: 3, pos: 1 }, { code: 59197169, loc: 8, seq: 5, pos: 10 }];
  const main = [55144522, 47355498, 5053103, 5053103, 3819470];
  await b.call('init', { seed: 3, players: [{ startingHand: 0, main: ten, board: hand([5318639, 32807846, 423705]) }, { startingHand: 0, main, board }] });
  let st = await toIdle(b);
  const before = await everything(b);
  for (const cards of [
    [at(1, 2, 2, 5053103)], [at(1, 8, 0, 55144522)], [at(1, 1, 0, 5053103)], [at(1, 16, 0, 5053103)], [at(1, 2, 0, 5053103), at(1, 2, 0, 89631139)],
    [at(1, 2, 0, 46986414)], [at(1, 2, 0, 5053103), at(1, 2, 1, 5053103), at(1, 4, 1, 5053103)],
    [at(1, 8, 2, 5053103)], [at(1, 8, 2, 47355498)], [at(1, 8, 5, 55144522)], [at(1, 4, 1, 55144522)],
    [at(1, 4, 3, 5053103)], [at(0, 2, 0, 5053103)],
  ]) out.push({ cards: cards.map((c) => [c.ctrl, c.loc, c.seq, c.code]), why: await why({ cards }) });
  const shapes = [1, 'x', {}, [1], [null], [{}], [[1, 2, 0, 5053103]], [{ ...at(1, 2, 0, 5053103), ctrl: 2 }], [{ ...at(1, 2, 0, 5053103), ctrl: -1 }], [{ ...at(1, 2, 0, 5053103), loc: 256 }], [{ ...at(1, 2, 0, 5053103), loc: 258 }],
    [{ ...at(1, 2, 0, 5053103), seq: 0.5 }], [{ ...at(1, 2, 0, 5053103), seq: 4294967296 }], [{ ...at(1, 2, 0, 5053103), code: '5053103' }], [{ ctrl: 1, loc: 2, seq: 0 }]];
  const codes = {};
  for (let round = 0; round < 4; round++) for (const cards of shapes) { const c = await refusal(b.call('fork', { cards })); codes[c] = (codes[c] ?? 0) + 1; }
  const { pid } = await b.call('hello');
  const children = execFileSync('ps', ['-A', '-o', 'ppid='], { encoding: 'utf8' }).split('\n').filter((l) => Number(l) === pid).length;
  out.push({ shapes: shapes.length, codes, children, duel: same(await everything(b), before), none: await b.call('fork', { cards: [], detach: true }) });

  // A target of the chain has to stay, the other cards may go; nothing in the middle of an effect.
  const hints = { hold: [0], autorespond: true };
  const activate = (code) => b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === code) }, hints });
  const until = async (kind, player) => { for (let i = 0; i < 20 && !(st.pending.kind === kind && st.pending.player === player); i++) {
    if (st.pending.kind === 'chain') st = (await b.call('respond', { answer: { index: -1 }, hints })).state;
    else { await b.call('autoAnswer'); st = (await b.call('process')).state; }
  } };
  st = (await activate(5318639)).state;
  await until('card', 0);
  const sees = st.pending.candidates.findIndex((c) => c.loc === 8 && c.seq === 2);
  const target = { kind: st.pending.kind, why: await why({ cards: [at(1, 2, 0, 5053103)] }) };
  st = (await b.call('respond', { answer: { indices: [sees] }, hints })).state;
  await until('chain', 0);
  out.push({ target, window: [st.pending.kind, st.pending.player, st.chain.length], targeted: await why({ cards: [at(1, 8, 2, 3819470)] }), other: await why({ cards: [at(1, 8, 5, 47355498)] }) });
  b.close();
};

// Bad `decks` and `seed`: an error each, no process, no descriptor left (the bridge may open few).
scenarios.forkBadOptions = async (out) => {
  const b = startBridge(null, { openFiles: 32 });
  await b.readyP;
  const noDuel = [await refusal(b.call('fork', { seed: 1 })), await refusal(b.call('fork', { decks: [[], []] }))];
  await b.call('init', { seed: 4, players: [{ startingHand: 0, main: ten.slice(0, 3) }, { startingHand: 0, main: ten.slice(0, 2) }] });
  const bad = [
    { decks: 1 }, { decks: 'x' }, { decks: {} }, { decks: { 0: [2, 1, 0] } }, { decks: [] }, { decks: [[2, 1, 0]] }, { decks: [[2, 1, 0], [1, 0], [0]] },
    { decks: [[2, 1], null] }, { decks: [[2, 1, 0, 3], null] }, { decks: [[2, 1, 1], null] }, { decks: [[3, 1, 0], null] }, { decks: [[2, 1, -1], null] },
    { decks: [[2, 1, 0.5], null] }, { decks: [[2, 1, '0'], null] }, { decks: [[2, 1, null], null] }, { decks: [[2, 1, 4294967296], null] }, { decks: [5, null] },
    { decks: [null, [0, 0]] }, { decks: [[2, 1, 0], [0, 2]] },
    { seed: -1 }, { seed: 1.5 }, { seed: 'x' }, { seed: {} }, { seed: [1, 2, 3] }, { seed: [1, 2, 3, 'x'] }, { seed: [0, 0, 0, 0] }, { detach: 'x' },
  ];
  const codes = {};
  const before = [await deckOf(b, 0), await deckOf(b, 1)];
  for (let round = 0; round < 4; round++) for (const fields of bad) {
    const code = await refusal(b.call('fork', fields));
    codes[code] = (codes[code] ?? 0) + 1;
  }
  const { pid } = await b.call('hello');
  const children = execFileSync('ps', ['-A', '-o', 'ppid='], { encoding: 'utf8' }).split('\n').filter((l) => Number(l) === pid).length;
  out.push({ noDuel, requests: 4 * bad.length, codes, children, duel: same([await deckOf(b, 0), await deckOf(b, 1)], before) });
  out.push({ next: await b.call('fork', { decks: [[0, 2, 1], [0, 1]], seed: 1 }), nulls: await b.call('fork', { decks: null, seed: null }), noDecks: await b.call('fork', { decks: [null, null] }) });
  b.close();
};

// `orderDecks`: the Decks of the duel itself in another order, for the draws, a mill and a search.
const setup = { seed: 4, players: [
  { startingHand: 0, main: ten, board: [...hand([55144522, 32807846, 37812118, 85852291]), { code: 85087012, loc: 4, seq: 0, pos: 1 }, { code: 3280747, loc: 8, seq: 0, pos: 10 }] },
  { startingHand: 0, main: ten.slice(0, 7) },
] };
// All a duel says of itself.
const whole = async (b, s) => [(await b.call('state', {}, s)).state, await deckOf(b, 0, s), await deckOf(b, 1, s), (await b.call('snapshot', {}, s)).players];
scenarios.orderDecks = async (out) => {
  const results = [];
  const b = startBridge(null, { onEvent: (e) => { results.push(e.results ?? e.name); } });
  await b.readyP;
  const events = { subscribe: ['tossCoin', 'tossDice', 'shuffleDeck'] };
  const orders = [shuffled(10, 1), shuffled(7, 2)];
  const want = [inOrder(ten, orders[0]), inOrder(ten.slice(0, 7), orders[1])];
  // Each part in a duel of its own; `result` is the request's.
  const begin = async (decksGiven, session) => { await b.call('init', { ...setup, events }); results.length = 0; return decksGiven && b.call('orderDecks', { decks: decksGiven }, session); };
  const handOf = async (player) => (await b.call('snapshot')).players[player].hand.map((c) => c.code);

  await begin();
  const start = await whole(b);
  const result = await b.call('orderDecks', { decks: [orders[0], null] });
  const now = await whole(b);
  out.push({ result, order: now[1], inOrder: same(now[1], want[0]), otherDeck: same(now[2], start[2]), theRest: same([now[0], now[3]], [start[0], start[3]]), events: results.length });
  out.push({ both: await begin(orders), inOrder: same((await whole(b)).slice(1, 3), want), none: await b.call('orderDecks', { decks: [null, null] }), still: same((await whole(b)).slice(1, 3), want) });
  await begin();
  out.push({ onlyPlayer1: await b.call('orderDecks', { decks: [null, orders[1]] }), inOrder: same((await whole(b)).slice(1, 3), [ten, want[1]]) });
  await begin([orders[0], null]);
  // Twice: the second order goes by the places after the first.
  await b.call('orderDecks', { decks: [orders[0], null] });
  out.push({ twice: same(await deckOf(b, 0), inOrder(want[0], orders[0])) });

  await begin(orders);
  await use(b, 55144522);
  const drawn = (await handOf(0)).slice(-2);
  let st = (await b.call('state')).state;
  while (!st.ended && st.turn < 2) st = (await b.call('respond', { answer: st.pending.kind === 'idle' ? { action: 'end' } : { index: -1 } })).state;
  out.push({ drawn, first: same(drawn, want[0].slice(0, 2)), opponent: same(await handOf(1), want[1].slice(0, 1)), left: same(await deckOf(b, 0), want[0].slice(2)) });

  await begin(orders);
  await use(b, 85087012);
  out.push({ milled: same((await b.call('snapshot')).players[0].grave.map((c) => c.code), want[0].slice(0, 3)), left: same(await deckOf(b, 0), want[0].slice(3)) });

  // The search lists the Deck in its new order.
  await begin(orders);
  st = (await b.call('state')).state;
  const hints = { hold: [0], autorespond: true };
  while (st.pending.kind === 'chain') st = (await b.call('respond', { answer: { index: -1 } })).state;
  st = (await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === 32807846) }, hints })).state;
  for (let i = 0; i < 20 && st.pending.kind !== 'card'; i++) {
    if (st.pending.kind === 'place') { await b.call('autoAnswer'); st = (await b.call('process')).state; }
    else st = (await b.call('respond', { answer: { index: -1 }, hints })).state;
  }
  const listed = st.pending.candidates;
  await b.call('respond', { answer: { indices: [0] } });
  out.push({ listed: listed.length, places: listed.every((c) => want[0][9 - c.seq] === c.code), found: (await handOf(0)).includes(listed[0].code), inDeck: (await deckOf(b, 0)).includes(listed[0].code) });

  // The random numbers are the ones of the duel without it: the same coin and die, and a shuffle
  // that moves the card of each place to the same place.
  const courses = [];
  for (const given of [null, [orders[0], null], [orders[1].concat([7, 8, 9]), orders[1]]]) {
    await begin(given);
    const before = await deckOf(b, 0);
    for (const code of [37812118, 3280747, 85852291]) await use(b, code);
    courses.push(JSON.stringify([results, (await deckOf(b, 0)).map((c) => before.indexOf(c))]));
  }
  out.push({ course: JSON.parse(courses[0]), same: courses.every((c) => c === courses[0]) });

  // In a fork and in a batch; the duel keeps its own order.
  await begin();
  const f = (await b.call('fork')).session;
  const inFork = await b.call('orderDecks', { decks: orders }, f);
  const batch = await b.call('batch', { requests: [{ type: 'orderDecks', decks: orders }, { type: 'query', name: 'fieldCard', args: { ctrl: 0, loc: 1, seq: 9 } }] });
  out.push({ inFork, order: same(await deckOf(b, 0, f), want[0]), batch: batch.results[0], top: batch.results[1].result.value.code === want[0][0] });

  // The queues of `take` keep what they hold: as in a fork made before the request.
  await b.call('init', { ...setup, recordMessages: true });
  await use(b, 55144522);
  await use(b, 85087012);
  const kept = (await b.call('fork')).session;
  await b.call('orderDecks', { decks: [shuffled((await deckOf(b, 0)).length, 3), orders[1]] });
  const queues = await b.call('take');
  out.push({ activations: queues.activations.map((c) => c.code), messages: queues.messages.length > 0, queues: same(queues, await b.call('take', {}, kept)) });

  // After the end of the duel only the order changes.
  st = (await b.call('init', { seed: 2, players: [{ startingHand: 0, main: ten }, { startingHand: 0, main: [] }] })).state;
  for (let i = 0; i < 20 && !st.ended; i++) st = (await b.call('respond', { answer: st.pending.kind === 'idle' ? { action: 'end' } : { index: -1 } })).state;
  const over = await whole(b);
  const late = await b.call('orderDecks', { decks: [orders[0], null] });
  const overNow = await whole(b);
  out.push({ ended: st.ended, winner: st.winner, late, inOrder: same(overNow[1], want[0]), theRest: same([overNow[0], ...overNow.slice(2)], [over[0], ...over.slice(2)]) });

  // A Main Phase prompt that lists monsters in the Deck: it says where each one is now, and an answer
  // means the same card.
  const wynns = [...ten.slice(0, 4), 31764353, ...ten.slice(4, 8), 4376658];
  st = (await b.call('init', { seed: 2, players: [{ startingHand: 0, main: wynns, board: [37744402, 37744402, 759393, 759393].map((code, seq) => ({ code, loc: 4, seq, pos: 1 })) }, { startingHand: 0, main: ten }] })).state;
  const spSummon = (x) => x.pending.spSummon.map((c) => ({ code: c.code, loc: c.loc, seq: c.seq }));
  await b.call('orderDecks', { decks: [orders[0], null] });
  const moved = (await b.call('state')).state;
  const places = moved.pending.spSummon.every((c) => inOrder(wynns, orders[0])[9 - c.seq] === c.code);
  let end = (await b.call('respond', { answer: { action: 'spsummon', index: 1 } })).state;
  for (let i = 0; i < 20 && end.pending.kind !== 'idle'; i++) end = (await b.call('respond', { answer: { index: end.pending.forced ? 0 : -1 } })).state;
  out.push({ before: spSummon(st), after: spSummon(moved), places, summoned: (await b.call('snapshot')).players[0].mzone.filter(Boolean).map((c) => c.code).includes(st.pending.spSummon[1].code) });
  b.close();
};

// A refused request changes nothing: not the other Deck, not the prompt, not the random numbers.
scenarios.orderDecksRefused = async (out) => {
  const b = startBridge();
  await b.readyP;
  const refused = async (fields, session) => { try { await b.call('orderDecks', fields, session); return 'ok'; } catch (e) { return `${e.code}: ${e.message}`; } };
  out.push({ noDuel: await refused({ decks: [[0], null] }) });
  const orders = [shuffled(10, 9), shuffled(10, 10)];
  const hints = { hold: [0], autorespond: true };
  const deck = [path.join(here, '../fixtures/scripts-deck'), '', 'official'];
  // To the middle of an effect: a search, the top cards looked at, a target chosen; and a prompt that
  // lists a card of player 0's Deck.
  for (const [code, scriptDirs] of [[32807846], [98645731], [5318639], [null, deck]]) {
    const course = async (asked) => {
      const traps = code === 5318639 ? [{ code: 44095762, loc: 8, seq: 0, pos: 10 }] : [];
      let st = (await b.call('init', { seed: 2, ...(scriptDirs ? { scriptDirs } : {}), players: [{ startingHand: 0, main: ten, board: [...hand(code ? [code] : []), ...traps] }, { startingHand: 0, main: ten, board: traps }] })).state;
      if (code) st = (await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === code) }, hints })).state;
      for (let i = 0; code && i < 20 && st.pending.kind !== 'card'; i++) {
        if (st.pending.kind === 'place') { await b.call('autoAnswer'); st = (await b.call('process')).state; }
        else st = (await b.call('respond', { answer: { index: -1 }, hints })).state;
      }
      const before = await whole(b);
      const said = [];
      let unchanged = true;
      for (const decksGiven of asked) {
        said.push(await refused({ decks: decksGiven }));
        unchanged &&= same(await whole(b), before);
      }
      const lines = [];
      await play(b, lines, { seed: 5, maxSteps: 40, maxTurn: 5 });
      return { kind: st.pending.kind, said, unchanged, end: [lines, await whole(b)] };
    };
    // The prompt that lists a card of player 0's Deck does not hold player 1's back.
    const asked = [[orders[0], orders[1]], [orders[0], null], ...(code ? [[null, orders[1]]] : []), [[0], orders[1]], [null, [0]]];
    const { end, ...line } = await course(asked);
    out.push({ code, ...line, goesOnAsBefore: same(end, (await course([])).end) });
  }
  // One of two orders is not right; other values.
  await b.call('init', { seed: 2, players: [{ startingHand: 0, main: ten }, { startingHand: 0, main: ten }] });
  const before = await whole(b);
  const said = [];
  for (const fields of [{ decks: [orders[0], [0, 1]] }, { decks: [orders[0].map((s) => s && s - 1), orders[1]] }, { decks: [orders[0]] }, { decks: ['x', null] }, { decks: [orders[0], [-1]] }, { decks: 1 }, { decks: null }, {}]) said.push(await refused(fields));
  out.push({ said, unchanged: same(await whole(b), before) });
  b.close();
};

// Whole games with `orderDecks` at any prompt that takes it: played again from the requests they are
// the same, and so are the forks and the states made before and after one.
scenarios.orderDecksPlay = async (out) => {
  const tally = { games: 10, ordered: 0, refused: 0, again: 0, plainForks: 0, states: 0, asFork: 0 };
  for (let n = 1; n <= tally.games; n++) {
    const b = startBridge();
    await b.readyP;
    const record = [];
    const recorder = { call: (type, fields, session) => { if (!session && type !== 'state') record.push([type, fields]); return b.call(type, fields, session); } };
    await recorder.call('init', { seed: n, shuffleDecks: true, players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }] });
    const course = async (s, seed) => { const lines = []; await play(b, lines, { seed, maxSteps: 15, maxTurn: 20, session: s }); return [lines, await whole(b, s)]; };
    const lines = [];
    for (let i = 0; i < 25; i++) {
      const st = await play(recorder, lines, { seed: 100 * n + i, maxSteps: 4, maxTurn: 20 });
      if (st.ended) break;
      const sizes = (await b.call('snapshot')).players.map((p) => p.deckCount);
      const fields = { decks: sizes.map((size, p) => (i + p) % 3 ? shuffled(size, 1000 * n + 2 * i + p) : null) };
      const look = i % 8 === 1;
      const made = look && { before: (await b.call('fork')).session, root: (await b.call('fork', { detach: true, rewind: true })).session, given: await b.call('fork', fields).catch(() => null) };
      const old = look && await whole(b);
      let ok = true;
      try { await recorder.call('orderDecks', fields); tally.ordered++; } catch (e) { if (e.code !== 'orderDecks') throw e; tally.refused++; ok = false; }
      if (!look || !ok) continue;
      const fresh = await whole(b);
      // Ordinary forks: one from before has the old order, one from after the new one, and
      // `fork { decks }` is the same as the duel put in that order.
      const after = (await b.call('fork')).session;
      const seed = 50 * n + i;
      const [oldLine, newLine] = [await course(made.before, seed), await course(after, seed)];
      if (!same(fresh.slice(1, 3), fields.decks.map((o, p) => o ? inOrder(old[1 + p], o) : old[1 + p]))) throw new Error('not in the order given');
      tally.plainForks++;
      if (same(await course(made.given.session, seed), newLine)) tally.asFork++;
      // States of one process: ordered, played on, then back to before it, twice.
      const state = async (from) => (await b.call('fork', { detach: true }, from)).session;
      const one = await state(made.root);
      const other = await state(made.root);
      await b.call('orderDecks', fields, one);
      const later = await state(one);
      const right = [same(await whole(b, one), fresh), same(await whole(b, other), old), same(await course(one, seed), newLine), same(await course(other, seed), oldLine),
        same(await course(later, seed), newLine), same(await course(await state(made.root), seed), oldLine), same(await whole(b, made.root), old), same(await whole(b), fresh)];
      if (right.every(Boolean)) tally.states++;
    }
    const end = await whole(b);
    b.close();
    const c = startBridge();
    await c.readyP;
    for (const [type, fields] of record) await c.call(type, fields).catch((e) => { if (e.code !== 'orderDecks') throw e; });
    if (same(await whole(c), end)) tally.again++;
    c.close();
  }
  out.push(tally);
};

// The default answer to "declare a card name", with the defaults of up to 0.1.8 and with
// `defaultsVersion: 2`: that one goes by the open cards only, whatever is in the Decks and hands.
async function declareName(out, defaultsVersion) {
  const names = [];
  const b = startBridge(null, { onEvent: (e) => { if (e.hintType === 8) names.push(Number(e.data)); } });
  await b.readyP;
  const setup = (mine, theirs, more = {}) => ({ seed: 3, events: { subscribe: ['hint'] }, ...(defaultsVersion ? { responder: { defaultsVersion } } : {}), ...more, players: [{ startingHand: 0, ...mine }, { startingHand: 5, ...theirs }] });
  const declared = async (code, options) => { await b.call('init', options); names.length = 0; await use(b, code); return names[0] ?? null; };
  const pool = [...new Set([...decks.classic.main, ...decks.spellcasters.main])].filter((c) => !ten.includes(c));
  const own = ten.filter((c) => c !== 423705);
  const lists = Array.from({ length: 8 }, (_, i) => shuffled(pool.length, 60 + i).slice(0, 15).map((k) => pool[k]));

  // D.D. Designator, Prohibition and Mind Crush: eight hands of the other player, two orders of the own Deck.
  for (const code of [33423043, 43711255, 15800838]) {
    const board = [...hand([5318639]), code === 15800838 ? { code, loc: 8, seq: 0, pos: 10 } : hand([code])[0]];
    const got = [];
    let inHand = 0;
    for (const theirs of lists) for (const main of [own, [...own].reverse()]) {
      const name = await declared(code, setup({ main, board }, { main: theirs }));
      got.push(name);
      if (theirs.slice(0, 5).includes(name)) inHand++;
    }
    out.push({ code, asked: got.length, names: [...new Set(got)], inHand });
  }
  // The player's own Deck, Extra Deck and hand: eight of each, the same open cards.
  const mine = [];
  for (const [i, main] of lists.entries()) mine.push(await declared(43711255, setup({ main, extra: decks.classic.extra.slice(i % 3), board: hand([43711255, ...lists[7 - i].slice(0, 4)]) }, { main: own })));
  out.push({ ownCards: mine.length, names: [...new Set(mine)] });
  const scriptDirs = [path.join(here, '../fixtures/scripts-declare'), '', 'official'];
  // The filter names the monsters of the own Deck, in its order.
  const orders = [];
  for (let i = 0; i < 4; i++) orders.push(await declared(55144522, setup({ main: shuffled(own.length, i).map((k) => own[k]), board: hand([55144522]) }, { main: lists[0] }, { scriptDirs })));
  out.push({ fromDeck: orders });

  // A card counts when it is open: one of the other player's, then one of the player's own.
  const places = { faceUp: { loc: 4, seq: 0, pos: 1 }, faceDown: { loc: 4, seq: 0, pos: 8 }, grave: { loc: 16, seq: 0, pos: 1 }, banished: { loc: 32, seq: 0, pos: 1 }, banishedFaceDown: { loc: 32, seq: 0, pos: 10 }, hand: { loc: 2, seq: 0, pos: 10 } };
  const seen = {};
  for (const [name, place] of Object.entries(places)) seen[name] = await declared(43711255, setup({ main: own, board: hand([43711255]) }, { main: lists[0], board: [{ code: 423705, ...place }] }));
  seen.material = await declared(43711255, setup({ main: own, board: hand([43711255]) }, { main: lists[0], board: [{ code: 84013237, loc: 4, seq: 0, pos: 1, materials: [423705] }] }));
  out.push({ open: seen });
  const ownOpen = {};
  for (const [name, place] of Object.entries(places)) ownOpen[name] = await declared(43711255, setup({ main: own, board: [...hand([43711255]), { code: 423705, ...place }] }, { main: lists[0] }));
  for (const [name, pos] of [['materialFaceDown', 8], ['extraFaceUp', 1], ['extraFaceDown', 8]]) {
    const card = name === 'materialFaceDown' ? { code: 84013237, loc: 4, seq: 0, pos, materials: [423705] } : { code: 1861629, loc: 64, seq: 0, pos };
    ownOpen[name] = await declared(43711255, setup({ main: own, board: [...hand([43711255]), card] }, { main: lists[0] }));
  }
  out.push({ ownOpen });

  // No open card fits: the lowest known one, whoever holds the other.
  const others = own.filter((c) => c !== 89631139 && c !== 46986414);
  const either = [];
  for (const main of [lists[0], [89631139, ...lists[0]]]) either.push(await declared(85852291, setup({ main: others, board: hand([85852291]) }, { main }, { scriptDirs })));
  out.push({ either });

  // No card at all fits: version 2 leaves the prompt to the caller.
  let st = (await b.call('init', setup({ main: own, board: hand([37812118]) }, { main: lists[0] }, { scriptDirs }))).state;
  while (st.pending.kind === 'chain') st = (await b.call('respond', { answer: { index: -1 } })).state;
  let r = await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === 37812118) } });
  const left = { status: r.status, kind: r.state.pending.kind, opcodes: r.state.pending.opcodes, answered: r.answered.map((a) => a.kind) };
  out.push(left);

  // The prompt held for the player (D.D. Designator: no Extra Deck monster): an Extra Deck monster, no
  // card at all, a card.
  const responder = { holdKinds: ['announceCard'], ...(defaultsVersion ? { defaultsVersion } : {}) };
  const tried = [];
  for (const answer of [{ code: 1861629 }, { raw: 'fd671c00' }, { code: 999999999 }, { code: 89631139 }]) {
    st = (await b.call('init', setup({ main: own, board: hand([33423043, 5318639]) }, { main: lists[0] }, { responder }))).state;
    const hints = { hold: [0] };
    r = await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === 33423043) }, hints });
    names.length = 0;
    const held = r.status;
    let said = 'ok';
    try { r = await b.call('respond', { answer, hints }); } catch (e) { said = `${e.code}: ${e.message}`; r = await b.call('advance', { hints }); }
    tried.push({ answer, held, said, names: [...names], kind: r.state.pending.kind });
  }
  out.push({ tried });
  b.close();
}
scenarios.declareName = async (out) => {
  await declareName(out);
  out.push({ defaultsVersion: 2 });
  await declareName(out, 2);
};

// The query for a list of names, and what a server says of the defaults it knows.
scenarios.declarable = async (out) => {
  const b = startBridge();
  await b.readyP;
  const { defaultsVersion } = await b.call('hello');
  const refused = async (type, fields) => { try { await b.call(type, fields); return 'ok'; } catch (e) { return `${e.code}: ${e.message}`; } };
  const players = [{ startingHand: 0, main: ten, board: hand([33423043, 5318639]) }, { startingHand: 5, main: ten }];
  const values = [];
  for (const v of [0, 3, '2', -1, null, 1, 2]) values.push([v, await refused('init', { players, responder: { defaultsVersion: v } })]);
  out.push({ defaultsVersion, values });
  const ask = (codes, session) => b.call('query', { name: 'declarable', args: { codes } }, session);
  for (const v of [1, 2]) {
    let st = (await b.call('init', { seed: 3, players, responder: { holdKinds: ['announceCard'], defaultsVersion: v } })).state;
    const early = await refused('query', { name: 'declarable', args: { codes: [89631139] } });
    st = (await b.call('respond', { answer: { action: 'activate', index: st.pending.activatable.findIndex((a) => a.code === 33423043) }, hints: { hold: [0] } })).state;
    const codes = [89631139, 1861629, 999999999, 46986414, 4294967296, 0, 46986414];
    const f = (await b.call('fork')).session;
    out.push({ version: v, early, kind: st.pending.kind, fit: (await ask(codes)).value, inFork: (await ask(codes, f)).value, none: (await ask([])).value,
      bad: [await refused('query', { name: 'declarable' }), await refused('query', { name: 'declarable', args: { codes: ['x'] } }), await refused('query', { name: 'declarable', args: { codes: [-1] } })],
      same: same(st, (await b.call('state')).state) });
  }
  b.close();
};

// What the defaults take from a Deck, an Extra Deck and a hand: with `defaultsVersion: 2` the same
// cards whatever the order. The spell of scripts-order asks for one choice, by its player's LP.
scenarios.defaultOrder = async (out) => {
  const told = [];
  const b = startBridge(null, { onEvent: (e) => { if (e.hintType === 9) told.push(Number(e.data)); } });
  await b.readyP;
  const scriptDirs = [path.join(here, '../fixtures/scripts-order'), '', 'official'];
  const main = [...ten, 423705, 423705, 69140098];
  const extra = [...new Set([1861629, 84013237, ...decks.classic.extra, ...decks.spellcasters.extra])].slice(0, 5);
  const kinds = ['ownDeck', 'otherDeck', 'ownHand', 'otherHand', 'ownExtra', 'otherExtra', 'deckAndGrave', 'unselectDeck', 'unselectHand', 'sumDeck', 'sumHand', 'sumGreaterDeck', 'sumGreaterHand'];
  const start = async (mode, k, responder) => {
    const put = (l, salt) => shuffled(l.length, 100 * k + salt).map((i) => l[i]);
    const side = (salt) => ({ startingHand: 0, main: put(main, salt), extra: put(extra, salt + 1), board: [...put(ten, salt + 2).map((code) => ({ code, loc: 2, seq: 0, pos: 10 })), { code: 6480253, loc: 16, seq: 0, pos: 1 }] });
    const [mine, theirs] = [side(1), side(5)];
    mine.board.push(hand([55144522])[0]);
    mine.lp = 1000 * mode;
    return b.call('init', { seed: 7, scriptDirs, responder, events: { subscribe: ['hint'] }, players: [mine, theirs] });
  };
  const taken = async () => { told.length = 0; await use(b, 55144522); const cards = []; for (let i = 0; i < told.length; i += 2) cards.push(told.slice(i, i + 2)); return cards; };
  const seen = (list) => [...new Set(list.map((x) => JSON.stringify(x)))];
  for (const defaultsVersion of [1, 2]) {
    const responder = { sum: 'checked', defaultsVersion };
    for (const [m, kind] of kinds.entries()) {
      const got = [];
      let firstTwo = 0; // the first two of the other player's hand: that one goes by place
      for (let k = 0; k < 8; k++) {
        await start(m + 1, k, responder);
        const theirs = (await b.call('snapshot')).players[1].hand.map((c) => c.code);
        got.push((await taken()).map(([code]) => code).sort((x, y) => x - y));
        if (same(theirs.slice(0, 2).sort((x, y) => x - y), got[k])) firstTwo++;
      }
      const codes = seen(got);
      out.push({ version: defaultsVersion, kind, duels: got.length, different: codes.length, ...(codes.length === 1 ? { codes: got[0] } : {}), ...(kind === 'otherHand' ? { firstTwo } : {}) });
    }
    // Copies: one duel, its Deck in eight orders; which of the three copies is taken.
    const copies = [];
    for (let k = 0; k < 8; k++) {
      await start(1, 0, responder);
      await b.call('orderDecks', { decks: [shuffled(main.length, 300 + k), null] });
      copies.push((await taken()).map(([, id]) => id).sort((x, y) => x - y));
    }
    out.push({ version: defaultsVersion, copies: seen(copies).length });
    // sortCard: a whole Deck, to the bottom and to the top; one duel, its Decks in eight orders.
    for (const [mode, kind] of [[14, 'sortBottom'], [15, 'sortTop']]) {
      const sorted = [];
      for (let k = 0; k < 8; k++) {
        await start(mode, 0, responder);
        await b.call('orderDecks', { decks: [shuffled(main.length, 500 + k), shuffled(main.length, 600 + k)] });
        sorted.push(await taken());
      }
      const codes = seen(sorted.map((l) => l.map(([code]) => code)));
      out.push({ version: defaultsVersion, kind, duels: 8, different: codes.length, withCopies: seen(sorted).length, ...(codes.length === 1 ? { codes: JSON.parse(codes[0]) } : {}) });
    }
    // Pot of Prosperity: two of the three cards on top go to the bottom.
    const bottoms = [];
    for (let k = 0; k < 6; k++) {
      const top = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]][k].map((i) => [423705, 2460565, 5053103][i]);
      await b.call('init', { seed: 7, scriptDirs, responder, players: [{ startingHand: 0, main: [...top, ...ten], extra, board: hand([84211599]) }, { startingHand: 0, main: ten }] });
      await use(b, 84211599);
      const bottom = [];
      for (const seq of [1, 0]) bottom.push((await b.call('query', { name: 'fieldCard', args: { ctrl: 0, loc: 1, seq } })).value.code);
      bottoms.push([(await b.call('snapshot')).players[0].hand.map((c) => c.code), bottom]);
    }
    out.push({ version: defaultsVersion, prosperity: seen(bottoms) });
    // A Tribute from the hand.
    const tributes = [];
    for (let k = 0; k < 8; k++) {
      const inHand = shuffled(6, 400 + k).map((i) => [423705, 5053103, 69140098, 40640057, 26202165, 70781052][i]);
      let st = (await b.call('init', { seed: 7, scriptDirs, responder, players: [{ startingHand: 0, main: ten, board: hand(inHand) }, { startingHand: 0, main: ten }] })).state;
      st = (await b.call('respond', { answer: { action: 'summon', index: st.pending.summonable.findIndex((c) => c.code === 70781052) } })).state;
      const snap = (await b.call('snapshot')).players[0];
      tributes.push([snap.mzone.filter(Boolean).map((c) => c.code), snap.grave.map((c) => c.code)]);
    }
    out.push({ version: defaultsVersion, tributes: seen(tributes) });
  }
  b.close();
};

// Effects lent to cards end with the one that lends them (patches/ygopro-core). An engine that then
// reads the freed entries mostly goes on by luck, so freed memory is overwritten here (by the C library
// of macOS and of glibc, hence without the duel's own heap): it ends at once.
const freedOverwritten = { OCGBRIDGE_HEAP: '0', MallocScribble: '1', MALLOC_PERTURB_: '85' };
// `play` again and again, each time with a new bridge; how often it ended by itself.
const plays = async (n, onEvent, play) => {
  const seen = { plays: n, ended: 0 };
  for (let i = 0; i < n; i++) {
    const b = startBridge(null, { env: freedOverwritten, onEvent });
    try {
      await b.readyP;
      seen.last = await play(b);
    } catch (err) {
      if (err.code !== 'died') throw err;
      seen.ended++;
    }
    b.close();
  }
  return seen;
};

// The spell of scripts-lend lends an effect to a whole Deck or many to one monster, by its player's LP,
// and all of them end: in the End Phase, at the end of the chain, when the monster that lends them is
// turned face-down or gets another card's effects, and when the activation that paid with them is negated.
scenarios.lentEffects = async (out) => {
  const scriptDirs = [path.join(here, '../fixtures/scripts-lend'), '', 'official'];
  const side = { startingHand: 0, main: [...ten, ...ten, ...ten, ...ten] };
  for (const [i, name] of ['endPhase', 'chainEnd', 'faceDown', 'replaced', 'negated'].entries()) {
    let told;
    const duel = async (b) => {
      told = [];
      const until = async (st, done) => {
        for (let n = 0; n < 20 && !done(st); n++) {
          const p = st.pending;
          st = (await (p.kind === 'chain' ? b.call('respond', { answer: { index: p.activatable.length ? 0 : -1 } }) : b.call('advance', { answerFirst: true }))).state;
        }
        return st;
      };
      let st = (await b.call('init', { seed: 7, scriptDirs, events: { subscribe: ['hint'] }, players: [
        { ...side, lp: 1000 * (i + 1), board: [...hand([55144522, 55144522]), { code: 85087012, loc: 4, seq: 0, pos: 1 }] },
        // Magic Jammer, and a card to discard for it.
        { ...side, board: name === 'negated' ? [{ code: 77414722, loc: 8, seq: 0, pos: 10 }, ...hand([5053103])] : [] },
      ] })).state;
      for (let k = 0; k < (name === 'faceDown' || name === 'replaced' ? 2 : 1); k++) {
        st = await until((await b.call('respond', { answer: { action: 'activate', index: 0 } })).state, (s) => s.pending.kind === 'idle');
      }
      if (name === 'endPhase') st = await until((await b.call('respond', { answer: { action: 'end' } })).state, (s) => s.turn === 2 && s.pending.kind === 'idle');
      const snap = (await b.call('snapshot')).players;
      return { turn: st.turn, prompt: st.pending.kind, told, field: snap.map((p) => [...p.mzone, ...p.szone].filter(Boolean).map((c) => [c.code, c.position ?? c.pos])), grave: snap.map((p) => p.grave.map((c) => c.code)) };
    };
    // Several duels in each bridge: in one alone the order of the entries is mostly a harmless one.
    out.push({ name, duelsEach: 20, ...(await plays(12, (e) => { if (e.hintType === 9) told.push(Number(e.data)); }, async (b) => { let last; for (let k = 0; k < 20; k++) last = await duel(b); return last; })) });
  }
};

// A duel as it was played: Solfachord Happiness gave an extra Pendulum Summon until the End Phase. The
// last turn is played twice, in a fork and in the duel itself; ten such duels in each bridge.
scenarios.lentEffectsDuel = async (out) => {
  const lines = fs.readFileSync(path.join(here, '../fixtures/lent-effects.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let forks = 0;
  const duel = async (b) => {
    const send = async ({ type, session, ...fields }, inFork) => b.call(type, fields, inFork);
    let fork;
    for (const line of lines) if (!line.session) { const r = await send(line); if (line.type === 'fork') fork = r.session; }
    const turn = lines.filter((line) => line.session);
    // A fork that ended by itself leaves the duel there, without its session.
    await (async () => { for (const line of turn) await send(line, fork); })().catch((err) => { if (err.code !== 'no_session') throw err; forks++; });
    let st;
    for (const line of turn) st = (await send(line)).state;
    return { turn: st.turn, phase: st.phase, prompt: st.pending.kind };
  };
  const seen = await plays(12, undefined, async (b) => { let last; for (let i = 0; i < 10; i++) last = await duel(b); return last; });
  out.push({ requests: lines.length, duelsEach: 10, ...seen, forksEnded: forks });
};


// A server built on the server library with C++ extensions
// (examples/extended-server): a query, a message filter, a replacement default.
if (EXTENDED_BIN) scenarios.extendedServer = async (out) => {
  const b = startBridge(null, { bin: EXTENDED_BIN });
  await b.readyP;
  out.push({ queries: (await b.call('hello')).queries });
  await b.call('init', {
    seed: 23, shuffleDecks: true, recordMessages: true,
    players: [{ main: decks.classic.main, extra: decks.classic.extra }, { main: decks.spellcasters.main, extra: decks.spellcasters.extra }],
  });
  const lines = [];
  await play(b, lines, { seed: 3, maxSteps: 300, maxTurn: 10 });
  out.push({ steps: lines.length, end: lines[lines.length - 1] });
  const recorded = (await b.call('take', { queues: ['messages'] })).messages;
  out.push({ damageTaken: await b.call('query', { name: 'damageTaken' }), hintsRecorded: recorded.filter((m) => m.msg === 2).length });
  b.close();
};

let failed = 0;
const dir = path.join(here, 'transcripts');
fs.mkdirSync(dir, { recursive: true });
for (const [name, run] of Object.entries(scenarios)) {
  if (only.length && !only.includes(name)) continue;
  const out = [];
  await run(out);
  const text = out.map((o) => JSON.stringify(o)).join('\n') + '\n';
  const file = path.join(dir, `${name}.ndjson`);
  if (UPDATE) {
    fs.writeFileSync(file, text);
    console.log(`golden ${name}: written (${out.length} lines)`);
    continue;
  }
  const want = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (want === text) { console.log(`golden ${name}: ok (${out.length} lines)`); continue; }
  failed++;
  const a = want.split('\n'), b = text.split('\n');
  const i = a.findIndex((l, k) => l !== b[k]);
  console.log(`golden ${name}: DIFFERS at line ${i + 1}\n  want ${a[i]}\n  got  ${b[i]}`);
}
process.exit(failed ? 1 : 0);
