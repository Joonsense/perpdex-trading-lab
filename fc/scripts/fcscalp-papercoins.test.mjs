// pe-1 paper only coins: the extras join paper, never the live set
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PAPER_EXTRA, paperCoins, isPaperOnly } from '../lib/fcscalp/papercoins.mjs';

const live = ['BTC', 'ETH', 'HYPE'];
const all = paperCoins(live);
assert.deepEqual(all.slice(0, 3), live, 'live coins first');
assert.equal(all.length, 3 + PAPER_EXTRA.length);
assert.equal(new Set(all).size, all.length, 'no duplicates');
assert.equal(paperCoins(['BTC', 'SUI']).filter((c) => c === 'SUI').length, 1, 'extra already live is not doubled');
const set = new Set(live);
for (const c of PAPER_EXTRA) assert.equal(isPaperOnly(c, set), true, c);
for (const c of live) assert.equal(isPaperOnly(c, set), false, c);
assert.equal(isPaperOnly('SUI', new Set([...live, 'SUI'])), false, 'joins the universe = live eligible');
assert.ok(!PAPER_EXTRA.includes('MEME'), 'MEME left out (spread)');
assert.ok(Object.isFrozen(PAPER_EXTRA));

// wiring: both order senders refuse paper only, both live lists filter them, the crash guard reads live coins only
const src = fs.readFileSync(new URL('./fcscalp/run.mjs', import.meta.url), 'utf8');
const guards = src.match(/if \(p\.paper_only \|\| isPaperOnly\(p\.coin, liveCoins\)\) \{[^\n]*return false; \}/g) || [];
assert.equal(guards.length, 2, 'tryLive and tryLiveV both refuse');
for (const fn of ['async function tryLive(', 'async function tryLiveV(']) {
  const i = src.indexOf(fn); const body = src.slice(i, i + 600);
  assert.ok(body.includes('isPaperOnly(p.coin, liveCoins)'), `${fn} guard at the top`);
}
assert.equal((src.match(/\}\)\)\.filter\(liveOk\);/g) || []).length, 2, 'opened and openedV filtered');
assert.ok(src.includes("if (!liveCoins.has(c)) continue; const b = withForming(readBars('hl', c)"), 'crash guard live coins only');
console.log('fcscalp-papercoins ok');
