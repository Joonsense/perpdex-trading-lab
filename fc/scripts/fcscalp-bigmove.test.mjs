// big move and big win recorder (reference only): detection, one record per cool window, features, wins grouped, lift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcbig-test-'));
const { BIG, seriesOf, featsAt, outcomeAt, scanCoin, bigWins, makeLift, bucketOf, bigLine } = await import('../lib/fcscalp/bigmove.mjs');
const { minutesOfSec } = await import('./fcscalp/bigmove.mjs');

// 3 h of 1m rows: flat at 100, then at minute 120 the coin runs +4% over 10 minutes; BTC flat
function rows() {
  const out = [], t0 = 1_800_000_000 - (1_800_000_000 % 60);
  for (let i = 0; i < 180; i++) {
    const px = i < 120 ? 100 : Math.min(104, 100 + (i - 119) * 0.4);
    out.push({ t: t0 + i * 60, c: { X: [px, px * 1.0005, px * 0.9995, px, 1.2, 1000, 900, 5, 0], BTC: [50000, 50010, 49990, 50000, 0.3, 5000, 5000, 9, 0] } });
  }
  return out;
}

test('bigmove: one big up move found, quiet for cool_m, features from the hour before', () => {
  const s = seriesOf(rows());
  const minutes = [];
  const mv = scanCoin('X', s.X, s.BTC, { onMinute: (f, big, dir, ret) => minutes.push({ big, dir, ret }) });
  assert.equal(mv.length, 1, 'a 10 minute run is one move');
  assert.equal(mv[0].dir, 1);
  assert.ok(mv[0].up >= BIG.move_bps);
  assert.ok(mv[0].t < s.X[0].t + 120 * 60 && mv[0].t >= s.X[0].t + 105 * 60, 'the first minute whose next 15m reach 300bp');
  assert.equal(mv[0].f.ret60, 0);
  assert.equal(mv[0].f.btc60, 0);
  assert.ok(minutes.filter((m) => m.big).length > 1, 'every big minute counts in the lift tally');
  assert.ok(minutes.every((m) => m.ret != null));
  assert.equal(scanCoin('X', s.X, s.BTC, { quietUntil: s.X.at(-1).t }).length, 0, 'a carried quiet window holds across runs');
});

test('bigmove: no features without a full hour before, no outcome without the 15 minutes after', () => {
  const s = seriesOf(rows());
  assert.equal(featsAt(s.X, 30, s.BTC), null);
  assert.equal(outcomeAt(s.X, s.X.length - 3), null);
  assert.ok(featsAt(s.X, 90, s.BTC));
});

test('bigmove: wins >= win_bps, many paper cells on one entry are one record, live closes use at - held', () => {
  const s = seriesOf(rows());
  const tin = s.X[100].t + 5;
  const w = bigWins([
    { cell: 'a', coin: 'X', side: 1, ts_in: tin, bps: 200 },
    { cell: 'b', coin: 'X', side: 1, ts_in: tin + 20, bps: 260 },
    { cell: 'c', coin: 'X', side: 1, ts_in: tin, bps: 90 },
    { coin: 'X', side: -1, at: (s.X[110].t + 1800) * 1000, held_h: 0.5, bps: 398, vid: 'v', reason: 'tp' },
  ], s);
  assert.equal(w.length, 2);
  const p = w.find((x) => x.src === 'paper');
  assert.equal(p.bps, 260); assert.deepEqual(p.cells.sort(), ['a', 'b']);
  const l = w.find((x) => x.src === 'live');
  assert.equal(l.t, s.X[110].t); assert.equal(l.why, 'tp'); assert.ok(l.f);
});

test('bigmove: lift tally continues from its dump, buckets fixed', () => {
  assert.equal(bucketOf([1, 2], 0.5), 0); assert.equal(bucketOf([1, 2], 1), 1); assert.equal(bucketOf([1, 2], 5), 2); assert.equal(bucketOf([1, 2], null), null);
  const L = makeLift();
  for (let i = 0; i < 300; i++) L.add({ vol60: 50 }, i < 30, 1, 10);
  for (let i = 0; i < 700; i++) L.add({ vol60: 5 }, false, 0, -1);
  const L2 = makeLift(JSON.parse(JSON.stringify(L.dump())));
  const t = L2.table({ minN: 200 });
  assert.equal(t.minutes, 1000); assert.equal(t.big, 30);
  const hi = t.rows.find((r) => r.feat === 'vol60' && r.bucket === '>= 40');
  assert.equal(hi.lift, 3.333); assert.equal(hi.up_pct, 100); assert.equal(hi.ret_w, 10);
  assert.equal(t.means.vol60, 18.5);
});

test('bigmove: the second tape becomes 1m bars; the brief line says reference only', () => {
  const m = minutesOfSec([[120, 10, 5, 0, 1, 0], [130, 12, 0, 7, 1, 1], [179, 9, 1, 1, 1, 0], [180, 11, 2, 2, 1, 0]]);
  assert.deepEqual(m.map((b) => [b.t, b.o, b.h, b.l, b.c, b.buy, b.sell, b.big]), [[120, 10, 12, 9, 9, 6, 8, 1], [180, 11, 11, 11, 11, 2, 2, 0]]);
  const line = bigLine({ counts: { moves: 4, wins: 9 }, today: { moves: 2, wins: 1, best: { coin: 'ZEC', dir: 1, up: 341.5, dn: -7 } }, lift_top: [{ feat: 'vol60', bucket: '>= 40', lift: 14.1, n: 28635 }] });
  assert.match(line, /큰 움직임 오늘 2건 최대 ZEC \+342bp · 큰 익절 1건 · 누적 움직임 4 익절 9 · 앞선 신호 1위 vol60 >= 40 ×14\.1 \(n 28635\) \(참고만\)/);
  assert.equal(bigLine(null), null);
});
