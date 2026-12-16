#!/usr/bin/env node
// Audits on the latest research run (no network, no keys, no orders).
//   node scripts/fcresearch/audit.mjs [--exp exp-...]
// writes audit_basis.json and funding_correction.json into the research store.
import { basisAudit, fundingAudit } from '../../lib/fcresearch/audits.mjs';
import { p, readJson, writeJson } from '../../lib/fcresearch/store.mjs';

const UNIVERSE = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'LINK', 'AVAX', 'SUI', 'HYPE']; // same as acquire.mjs
const args = process.argv.slice(2);
const i = args.indexOf('--exp');
const exp = i >= 0 ? args[i + 1] : readJson(p('runs', 'latest.json'))?.exp;
if (!exp) { console.error('no run'); process.exit(1); }
const result = readJson(p('runs', exp, 'result.json'));
const basis = result?.results?.find((x) => x.id === 'basis_xv');
const trades = readJson(p('runs', exp, 'basis_xv.trades.json'));
const t0 = Date.now();
const b = basisAudit(basis, trades, { U: UNIVERSE });
writeJson(p('audit_basis.json'), { exp, at: new Date().toISOString(), ...b });
console.log('basis', b.verdict, JSON.stringify(b.latency_sweep?.map((s) => [s.latency_bars, s.oos_n, s.oos_bps])), `${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const f of b.findings || []) console.log('  ', f);
const f = fundingAudit(readJson(p('diagnosis.json')));
writeJson(p('funding_correction.json'), { at: new Date().toISOString(), source: 'diagnosis.json', ...f });
const m = f.runs?.find((x) => x.trades_n);
if (m) console.log('funding', JSON.stringify(m.totals), JSON.stringify(m.verifiable), JSON.stringify(m.verifiable_all));
for (const c of f.cause || []) console.log('  ', c);
