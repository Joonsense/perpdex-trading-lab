// R09 (2026-12-03): scalp/stopadapt.off turns sa-1 off. Without the file k and r follow the state as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STOP_ADAPT as A, stopK, riskR, clusterGuard, stopAdaptOff, saInputs, offState, STOP_ADAPT_OFF_FILE } from '../lib/fcscalp/stopadapt.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const now = 10_000_000_000;
const state = { on: true, cells: { c: { k: 0.8, r: 0.5, r_why: 'x' }, d: { k: 1.6, r: 1.25, r_why: 'y' } } };
const closes = [{ at: now - 20 * 60e3, side: 1, reason: 'cell_stop' }, { at: now - 10 * 60e3, side: 1, reason: 'stop' }];
const kr = (inp, cell, side) => ({ k: stopK(inp.state, cell), r: riskR(inp.state, cell, side, now, inp.cluster).r });

test('saInputs: no off file -> k and r as before, cluster guard applies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-off-'));
  assert.equal(stopAdaptOff(dir), false);
  const inp = saInputs({ state, cluster: clusterGuard(closes, now), off: stopAdaptOff(dir), now });
  const c = kr(inp, 'c', 1), d = kr(inp, 'd', -1);
  console.log(`  off file absent: c k=${c.k} r=${c.r}, d k=${d.k} r=${d.r}`);
  assert.deepEqual(c, { k: 0.8, r: A.r_min / 2 });   // r 0.5 x cluster 0.5, floor r_min/2
  assert.deepEqual(d, { k: 1.6, r: 1.25 });
  assert.equal(inp.state, state);
});

test('saInputs: off file present -> k = 1 and r = 1 for every cell and side, cluster ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-off-'));
  fs.writeFileSync(path.join(dir, STOP_ADAPT_OFF_FILE), '');
  assert.equal(stopAdaptOff(dir), true);
  const inp = saInputs({ state, cluster: clusterGuard(closes, now), off: stopAdaptOff(dir), now });
  for (const [cell, side] of [['c', 1], ['c', -1], ['d', 1], ['zz', -1]]) {
    const x = kr(inp, cell, side);
    console.log(`  off file present: ${cell} side ${side} k=${x.k} r=${x.r}`);
    assert.deepEqual(x, { k: 1, r: 1 });
  }
  assert.equal(inp.state.on, false); assert.deepEqual(inp.cluster, {});
  assert.equal(state.on, true);   // input state not mutated
  assert.equal(offState(null, 5).on, false);
});

test('runner: with the off file the hourly script writes on:false and run.mjs readers give k 1 r 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-off-run-'));
  const scalp = path.join(dir, 'scalp'); fs.mkdirSync(scalp, { recursive: true });
  fs.writeFileSync(path.join(scalp, 'stopadapt.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(scalp, STOP_ADAPT_OFF_FILE), '');
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/fcscalp/stopadapt.mjs')], { env: { ...process.env, FCOPP_DIR: dir }, encoding: 'utf8' });
  assert.match(out, /sa-1 off/);
  const w = JSON.parse(fs.readFileSync(path.join(scalp, 'stopadapt.json'), 'utf8'));
  assert.equal(w.on, false); assert.equal(w.off_by, STOP_ADAPT_OFF_FILE);
  assert.equal(stopK(w, 'c'), 1); assert.equal(riskR(w, 'c', 1, now, null).r, 1);
  assert.equal(fs.existsSync(path.join(scalp, 'stopadapt.jsonl')), false);   // no adaptation ran
});
