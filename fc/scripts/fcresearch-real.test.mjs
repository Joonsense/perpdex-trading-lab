// fcresearch real data tests. Read only over the local research store; skipped when it does not exist.
// Kept apart from the synthetic tests so a real data result is never mistaken for a synthetic one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RESEARCH_DIR, readJson, p, seriesPath } from '../lib/fcresearch/store.mjs';
import { STRATEGIES, UNTESTABLE } from '../lib/fcresearch/strategies.mjs';

const latest = readJson(p('runs', 'latest.json'));
const skip = !fs.existsSync(path.join(RESEARCH_DIR, 'catalog.json')) || !latest ? 'research store or batch run missing' : false;
const result = latest ? readJson(p('runs', latest.exp, 'result.json')) : null;

test('catalog: every planned series is on disk; failures are listed, not hidden', { skip }, () => {
  const cat = readJson(p('catalog.json'));
  assert.ok(cat.series.length >= 100, `only ${cat.series.length} series`);
  assert.ok(Array.isArray(cat.failures));
  for (const s of cat.series) assert.ok(fs.existsSync(seriesPath(s.venue, s.symbol, s.kind, s.res) + '.bin'), `${s.venue} ${s.symbol} ${s.kind} missing on disk`);
});

test('batch result: every strategy classified; untestable ones are reported separately', { skip }, () => {
  const ids = result.results.map((r) => r.id);
  for (const S of STRATEGIES) assert.ok(ids.includes(S.id), `${S.id} missing from the run`);
  for (const r of result.results) assert.ok(['candidate', 'watch', 'reject', 'unverifiable'].includes(r.class));
  assert.equal(result.untestable.length, UNTESTABLE.length);
  for (const r of result.ranking) assert.ok(r.class !== 'candidate' || (r.oos_bps > 0 && r.latency1_bps > 0), `${r.id} candidate with non positive OOS`);
});

test('trades: no look ahead, IS/OOS split by signal time, ledger identity holds', { skip }, () => {
  for (const r of result.results) {
    const S = STRATEGIES.find((x) => x.id === r.id);
    const splits = new Map(S.items(result.universe).map((it) => [it.key, it.split]));
    const f = p('runs', result.exp, `${r.id}.trades.json`);
    if (!fs.existsSync(f)) continue;
    const tr = readJson(f);
    for (const [side, list] of Object.entries({ is: tr.is || [], oos: tr.oos || [] })) {
      for (const t of list) {
        assert.ok(t.t_entry >= t.t_signal, `${r.id} entry before its signal`);
        assert.ok(t.t_exit >= t.t_entry, `${r.id} exit before entry`);
        assert.ok(Math.abs(t.net - (t.gross + t.funding - t.fees - t.slip)) < 1e-3, `${r.id} ledger identity`);
        const sp = splits.get(t.slot); assert.ok(sp, `${r.id} unknown slot ${t.slot}`);
        assert.ok(side === 'is' ? t.t_signal < sp : t.t_signal >= sp, `${r.id} trade on the wrong side of the split`);
      }
    }
  }
});

test('experiments log: one record per strategy run, append only', { skip }, () => {
  const lines = fs.readFileSync(p('experiments.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.length >= STRATEGIES.length);
  for (const e of lines.slice(-STRATEGIES.length)) { assert.ok(e.exp && e.id && e.class); assert.equal(e._trades, undefined); }
});
