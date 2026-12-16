// mk-1 maker paper report: per venue fill rate, net bp after maker fees, the taker twin's bp on the same trades,
// missed trades' twin bp (missed winners show here) and drift after the fill. `node scripts/fcscalp/maker-report.mjs [days] [--cells]`
import { judgeMaker, MAKER_PAPER } from '../../lib/fcscalp/makerpaper.mjs';
import { readMakerRowsV } from '../../lib/fcscalp/store.mjs';

const days = Number(process.argv.find((a) => /^\d+(\.\d+)?$/.test(a))) || 7;
const nowS = Math.floor(Date.now() / 1000);
const V = ['hyperliquid', 'lighter', 'extended', 'pacifica', 'binance', 'bybit', 'ondo'];
const f = (x, s = '') => (x == null ? '-' : `${x}${s}`);
console.log(`${MAKER_PAPER.version} maker paper, last ${days}d (gate: filled >= ${MAKER_PAPER.gate.n}, fill >= ${MAKER_PAPER.gate.fill_min * 100}%, mean > 0, t >= ${MAKER_PAPER.gate.t})`);
console.log('venue        posted  filled  fill%   win%   mean   t      twin   missTwin drift  makerExit  verdict');
for (const v of V) {
  const rows = readMakerRowsV(v, nowS, days);
  if (!rows.length) continue;
  const j = judgeMaker(rows);
  console.log([v.padEnd(12), String(j.n_post).padStart(6), String(j.n_fill).padStart(7), f(j.fill_pct).padStart(6), f(j.win_pct).padStart(6), f(j.mean_bps).padStart(6), f(j.t).padStart(6),
    f(j.twin_bps).padStart(6), f(j.miss_twin_bps).padStart(8), f(j.drift_bps).padStart(6), f(j.maker_exit_pct, '%').padStart(10), j.pass ? ' PASS' : ` ${j.why}`].join(' '));
  if (process.argv.includes('--cells')) {
    const by = {};
    for (const r of rows) (by[`${r.cell}|${r.side}`] ||= []).push(r);
    const top = Object.entries(by).map(([k, rs]) => [k, judgeMaker(rs, { ...MAKER_PAPER.gate, n: 30 })]).filter(([, j]) => j.n_fill >= 30).sort((a, b) => b[1].mean_bps - a[1].mean_bps).slice(0, 8);
    for (const [k, j] of top) console.log(`   ${k.padEnd(48)} n ${j.n_fill} fill ${j.fill_pct}% win ${j.win_pct}% mean ${j.mean_bps} t ${j.t} twin ${j.twin_bps}`);
  }
}
