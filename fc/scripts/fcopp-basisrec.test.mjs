// bc-2 basis recovery measurement (owner 2026-12-01 "유지하고 측정")
import test from 'node:test';
import assert from 'node:assert/strict';
import { BC2, basisRow, recoveryPairs, basisReport } from '../lib/fcopp/basisrec.mjs';

const H = 3600_000, M = 60_000;
const q = (m) => ({ bid: m - 0.01, ask: m + 0.01 });

test('basisRow: pacifica minus ondo mid in bp, skips unquoted coins, null when none', () => {
  const r = basisRow({ pacifica: { SOL: q(100.2), BTC: q(1) }, ondo: { SOL: q(100) } }, ['SOL', 'BTC', 'ETH'], 5);
  assert.deepEqual(r, { at: 5, b: { SOL: 20 } });
  assert.equal(basisRow({ pacifica: {}, ondo: {} }, ['SOL']), null);
});

test('recoveryPairs: sign aware, matches the sample near at + h, skips small gaps', () => {
  const rows = [
    { at: 0, b: { A: 20, B: -10, C: 1 } },
    { at: H + 5 * M, b: { A: 5, B: -14, C: 0 } },
  ];
  const p = recoveryPairs(rows, 1);
  const by = Object.fromEntries(p.map((x) => [x.coin, x]));
  assert.equal(by.A.x, 15);                   // 20 -> 5 closed 15bp
  assert.equal(by.A.share, 0.75);
  assert.equal(by.B.x, -4);                   // -10 -> -14 widened
  assert.equal(by.C, undefined);              // |1| < 3bp
  assert.equal(recoveryPairs([{ at: 0, b: { A: 20 } }, { at: H + 30 * M, b: { A: 0 } }], 1).length, 0);  // outside tolerance
});

test('basisReport: buckets, horizons and realized gain on closed pairs', () => {
  const rows = [];
  for (let i = 0; i <= 30; i++) rows.push({ at: i * 10 * M, b: { A: i % 6 === 0 ? 12 : 2 } });
  const rep = basisReport(rows, [{ out: 1, basis_in_bps: -8, basis_out_bps: -2 }, { out: 2, basis_in_bps: 4, basis_out_bps: null }]);
  assert.equal(rep.table.length, BC2.horizons_h.length * BC2.buckets.length);
  const r = rep.table.find((x) => x.h === 1 && x.bucket === '10-20');
  assert.ok(r.n >= 3);
  assert.equal(r.mean_rec_bps, 10);           // 12 -> 2
  assert.equal(r.verdict, 'COLLECTING');
  assert.equal(rep.closed.n, 1);
  assert.equal(rep.closed.mean_gain_bps, 6);  // long the cheap venue: -8 -> -2 earns 6bp
  assert.equal(rep.span.rows, 31);
});
