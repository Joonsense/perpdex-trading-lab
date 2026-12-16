// fclead report: per venue, how much of Binance's move the venue had at t0 and caught by +1/+2/+5/+10 s (bp, signed by
// the Binance side). Positive "later" = room to trade on the follower after seeing Binance. Costs are not taken off here.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
export function summarize(rows) {
  const out = {};
  for (const e of rows) for (const v of Object.keys(e.t0 || {})) {
    if (v === 'binance' || e.t0[v] == null) continue;
    const o = out[v] || (out[v] = { n: 0, at0: 0, later: {} });
    o.n++;
    const b0 = e.t0.binance, base = e.t0[v];
    for (const [s, q] of Object.entries(e.marks || {})) {
      if (q?.[v] == null) continue;
      const l = o.later[s] || (o.later[s] = { n: 0, sum: 0, pos: 0 });
      const bp = ((q[v] - base) / base) * 1e4 * e.side;
      l.n++; l.sum += bp; if (bp > 0) l.pos++;
    }
    void b0;
  }
  for (const o of Object.values(out)) for (const l of Object.values(o.later)) { l.avg_bps = Math.round((l.sum / l.n) * 10) / 10; l.pos_pct = Math.round((l.pos / l.n) * 100); delete l.sum; delete l.pos; }
  return out;
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const D = path.join(os.homedir(), '.perpdex-lab/fcopp/lead');
  const rows = fs.existsSync(D) ? fs.readdirSync(D).filter((f) => f.startsWith('events-')).flatMap((f) => fs.readFileSync(path.join(D, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) : [];
  console.log(`events ${rows.length}`);
  for (const [v, o] of Object.entries(summarize(rows))) console.log(v.padEnd(12), `n ${o.n}`, Object.entries(o.later).map(([s, l]) => `+${s}s ${l.avg_bps}bp (${l.pos_pct}% same way)`).join('  '));
}
