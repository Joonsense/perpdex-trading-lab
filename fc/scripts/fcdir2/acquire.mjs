#!/usr/bin/env node
// node scripts/fcdir2/acquire.mjs [--no-bn] [--no-hl] [--no-fund]   universe + Binance long history (2020-01 on, backfilled once)
// + Binance funding settlements + HL recent history (free public reads; Binance is not the shared HL IP budget)
import { refreshUniverse, readUniverse, binanceHistory, binanceFunding, hlHistory } from '../../lib/fcdir2/data.mjs';
const has = (f) => process.argv.includes(f);
const u = has('--no-hl') ? readUniverse() : await refreshUniverse();
console.log('universe', u.coins.map((c) => c.coin).join(' '));
const d = (t) => (t ? new Date(t).toISOString().slice(0, 10) : '·');
for (const { coin } of u.coins) {
  const out = {};
  for (const [k, f, on] of [['bn', binanceHistory, !has('--no-bn')], ['fund', binanceFunding, !has('--no-fund')]]) {
    if (!on) continue;
    try { out[k] = await f(coin); } catch (e) { out[k] = { error: e.message }; if (/stop/.test(e.message)) { console.log(coin, out); process.exit(3); } }
  }
  if (!has('--no-hl')) { try { out.hl = await hlHistory(coin); } catch (e) { out.hl = { error: e.message }; } }
  console.log(coin.padEnd(6), 'bn', out.bn ? (out.bn.missing ? 'missing' : `${out.bn.bars ?? out.bn.error} ${d(out.bn.first)}~${d(out.bn.last)}`) : '·',
    '| fund', out.fund ? `${out.fund.n ?? out.fund.error} ${d(out.fund.first)}~${d(out.fund.last)}` : '·',
    '| hl', out.hl ? `${out.hl.bars ?? out.hl.error} ${d(out.hl.first)}~${d(out.hl.last)}` : '·');
}
