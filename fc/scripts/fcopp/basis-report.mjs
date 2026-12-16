#!/usr/bin/env node
// bc-2 basis recovery report (lib/fcopp/basisrec.mjs). Read only: basis_track.jsonl (written by the paper runner
// scripts/fcopp/volfarm.mjs every 10 min) plus closed rows of volfarm3_paper.json and volfarm_live.json.
// Writes basis_report.json next to them. No network, no order.
// Usage: node scripts/fcopp/basis-report.mjs [--json]
import { fp, readJ, writeJ, readL } from '../../lib/fcopp/store.mjs';
import { BC2, basisReport } from '../../lib/fcopp/basisrec.mjs';

const rows = readL(fp(BC2.file), BC2.keep);
const closed = ['volfarm3_paper.json', 'volfarm_live.json'].flatMap((f) => (readJ(fp(f), null)?.closed || []).map((c) => ({ ...c, src: f })));
const rep = { at: Date.now(), ...basisReport(rows, closed) };
writeJ(fp('basis_report.json'), rep);
if (process.argv.includes('--json')) { console.log(JSON.stringify(rep, null, 1)); process.exit(0); }
const iso = (t) => (t ? new Date(t).toISOString().slice(0, 16) : '-');
console.log(`bc-2 basis recovery | rows ${rep.span?.rows ?? 0} ${iso(rep.span?.from)} .. ${iso(rep.span?.to)}`);
console.log('h   gap bp  n      mean rec bp  share %  t      days  t_day  verdict');
for (const r of rep.table) console.log(`${String(r.h).padEnd(4)}${r.bucket.padEnd(8)}${String(r.n).padEnd(7)}${String(r.mean_rec_bps ?? '-').padEnd(13)}${String(r.share_pct ?? '-').padEnd(9)}${String(r.t ?? '-').padEnd(7)}${String(r.days ?? '-').padEnd(6)}${String(r.t_day ?? '-').padEnd(7)}${r.verdict}`);
console.log(`closed carry pairs with basis: ${rep.closed.n}, mean gain from the gap ${rep.closed.mean_gain_bps ?? '-'} bp, t ${rep.closed.t ?? '-'}`);
