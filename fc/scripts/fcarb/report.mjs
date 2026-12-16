#!/usr/bin/env node
// fcarb report: what the paper bot has seen, by pair class, and what it judged.
//   node scripts/fcarb/report.mjs [--json]      reads ARB_DIR (FCARB_DIR overrides), writes ARB_DIR/report.json
// Sections: census per class (how often a gap beat every cost), gate per bucket (collect / candidate / reject),
// funding carry leaders and how long each has persisted (carry_hist.jsonl), KRW premium per coin (Upbit vs USDT).
// Read only on the bot's files; no network.
import fs from 'node:fs';
import path from 'node:path';
import { ARB_DIR } from '../../lib/fcarb/config.mjs';
import { readTrades, summarize, byMode } from '../../lib/fcarb/stats.mjs';

const dir = process.env.FCARB_DIR || ARB_DIR;
const rd = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
const r = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const q = (xs, p) => { if (!xs.length) return null; const s = xs.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

const census = rd('census.json')?.rows || [];
const feeds = rd('feeds.json');
const carry = rd('carry.json');
const trades = readTrades(dir);

// ---- census by class: share of priced samples where taker x taker cleared every cost, best seen, maker gap
const classes = {};
for (const c of census) {
  const o = (classes[c.cls] ||= { pairs: 0, ready_pairs: 0, ready: 0, tt_pos_w: 0, z_hit_w: 0, blocked_w: 0, z_far_w: 0, best: null, pos_pairs: 0, tau: [] });
  o.pairs++;
  if (!c.ready) continue;
  o.ready_pairs++; o.ready += c.ready;
  o.tt_pos_w += (c.tt_pos || 0) * c.ready; o.z_hit_w += (c.z_hit || 0) * c.ready;
  o.blocked_w += (c.blocked || 0) * c.ready; o.z_far_w += (c.z_far || 0) * c.ready;
  if (c.tt_best != null && (o.best == null || c.tt_best > o.best.bp)) o.best = { bp: c.tt_best, key: c.key };
  if (c.tt_pos > 0) o.pos_pairs++;
  if (c.tau_s != null) o.tau.push(c.tau_s);
}
const classRows = Object.entries(classes).map(([cls, o]) => ({
  cls, pairs: o.pairs, ready_pairs: o.ready_pairs,
  tt_pos_pct: o.ready ? r((100 * o.tt_pos_w) / o.ready, 3) : null,
  z_hit_pct: o.ready ? r((100 * o.z_hit_w) / o.ready, 2) : null,
  blocked_pct: o.ready ? r((100 * o.blocked_w) / o.ready, 1) : null,
  z_far_pct: o.ready ? r((100 * o.z_far_w) / o.ready, 2) : null,
  pairs_with_pos: o.pos_pairs, best_tt_bp: o.best?.bp ?? null, best_pair: o.best?.key ?? null,
  tau_med_s: q(o.tau, 0.5),
}));

// ---- pairs that came closest (positive TT share first, then best EV)
const leaders = census.filter((c) => !c.track && c.ready > 0)
  .sort((a, b) => (b.tt_pos || 0) - (a.tt_pos || 0) || (b.tt_best ?? -1e9) - (a.tt_best ?? -1e9)).slice(0, 15)
  .map((c) => ({ key: c.key, cls: c.cls, tt_pos_pct: r(100 * (c.tt_pos || 0), 3), tt_best: c.tt_best, mu: c.mu, sigma: c.sigma, tau_s: c.tau_s, mt_gap_bp: c.mt_gap_bp }));

// ---- KRW premium: mu is the persistent offset ln(ref/upbit) in bp; premium = −mu (Upbit rich → positive)
// The level needs only the EWMA, not the AR warm up, so any sampled row counts. A gap over 10 % is a ticker naming a
// different token on Upbit (11-25: SKY −39 %), listed apart and kept out of the summary.
const KRW_MISMATCH_BP = 1000;
const krwAll = census.filter((c) => c.cls === 'krw' && c.mu != null && c.n > 0).map((c) => ({ coin: c.coin, ref: c.B, premium_bp: r(-c.mu, 1), sigma: c.sigma, tau_s: c.tau_s, n: c.n }));
const krwMismatch = krwAll.filter((x) => Math.abs(x.premium_bp) > KRW_MISMATCH_BP);
const krw = krwAll.filter((x) => Math.abs(x.premium_bp) <= KRW_MISMATCH_BP).sort((a, b) => b.premium_bp - a.premium_bp);
const krwSummary = krw.length ? { coins: krw.length, median_bp: r(q(krw.map((x) => x.premium_bp), 0.5), 1), p10: r(q(krw.map((x) => x.premium_bp), 0.1), 1), p90: r(q(krw.map((x) => x.premium_bp), 0.9), 1), usdt_krw: feeds?.usdt_krw ?? null } : null;

// ---- carry persistence: for each current leader, how many of the last 24 h of polls had the same coin/kind/legs
// with a spread at least half of today's (tracked so a hold to collect funding is judged on persistence, not one print)
const histF = path.join(dir, 'carry_hist.jsonl');
const hist = fs.existsSync(histF) ? fs.readFileSync(histF, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
const since = Date.now() - 24 * 3600_000, recent = hist.filter((h) => h.t >= since);
const carryRows = (carry?.rows || []).filter((x) => x.bp_h > 0).slice(0, 20).map((x) => {
  const seen = recent.map((h) => h.rows.find(([c, k, L, S]) => c === x.coin && k === x.kind && L === x.L && S === x.S));
  const held = seen.filter((s) => s && s[4] >= x.bp_h / 2).length;
  // over 10 bp/h (≈ 876 % APR) is a delisting or a broken funding print far more often than real carry (11-25: ACE 37)
  return { ...x, flag: x.bp_h > 10 ? 'check' : '', polls_24h: recent.length, persist_pct: recent.length ? r((100 * held) / recent.length, 0) : null, mean_bp_h_24h: r(mean(seen.filter(Boolean).map((s) => s[4])), 4) };
});

// ---- opportunity episodes (opps.jsonl): every stretch where an entry would have cleared every cost (TT) or a maker quote
// would have sat at or inside the touch (MT), with how long it lasted, its peak, and the thinner leg's depth
const oppF = path.join(dir, 'opps.jsonl');
const opps = fs.existsSync(oppF) ? fs.readFileSync(oppF, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((o) => o && o.t1 >= since && !o.track) : [];
const oppAgg = (keyOf) => {
  const m = new Map();
  for (const o of opps) { const k = keyOf(o); const x = m.get(k) || { key: k, n: 0, lasting_3s: 0, total_s: 0, best_bp: -Infinity, durs: [], peaks: [], depth: [] }; x.n++; x.total_s += o.dur_s; if (o.dur_s >= 3) x.lasting_3s++; x.best_bp = Math.max(x.best_bp, o.peak_bp); x.durs.push(o.dur_s); x.peaks.push(o.peak_bp); if (o.depth_usd != null) x.depth.push(o.depth_usd); m.set(k, x); }
  return [...m.values()].map(({ durs, peaks, depth, ...x }) => ({ ...x, best_bp: r(x.best_bp, 2), med_dur_s: q(durs, 0.5), med_peak_bp: r(q(peaks, 0.5), 2), med_depth_usd: q(depth, 0.5) })).sort((a, b) => b.lasting_3s - a.lasting_3s || b.total_s - a.total_s);
};
const oppClass = oppAgg((o) => `${o.kind}|${o.cls}`);
const oppPairs = oppAgg((o) => `${o.kind}|${o.key}`).slice(0, 20);

const out = {
  t: Date.now(), dir, version: census[0] ? (rd('state.json')?.v ?? null) : null,
  feeds: feeds?.feeds ?? null,
  classes: classRows, leaders,
  gate: summarize(trades), modes: byMode(trades), trades: trades.length,
  opps_24h: opps.length, opp_classes: oppClass, opp_pairs: oppPairs,
  carry: carryRows, krw: krwSummary, krw_top: krw.slice(0, 10), krw_bottom: krw.slice(-5), krw_mismatch: krwMismatch,
};
fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(out, null, 1));

if (process.argv.includes('--json')) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }
const tbl = (rows, cols) => {
  if (!rows.length) return '  (none)\n';
  const w = cols.map((c) => Math.max(c.length, ...rows.map((x) => String(x[c] ?? '').length)));
  const line = (x) => '  ' + cols.map((c, i) => String(x[c] ?? '').padEnd(w[i])).join('  ');
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join('\n') + '\n';
};
let s = `fcarb report  ${new Date(out.t).toISOString()}  dir ${dir}  trades ${out.trades}\n\n`;
s += 'classes (share of priced samples)\n' + tbl(classRows, ['cls', 'pairs', 'ready_pairs', 'tt_pos_pct', 'z_hit_pct', 'blocked_pct', 'z_far_pct', 'pairs_with_pos', 'best_tt_bp', 'tau_med_s', 'best_pair']);
s += '\nclosest pairs\n' + tbl(leaders, ['key', 'cls', 'tt_pos_pct', 'tt_best', 'mu', 'sigma', 'tau_s', 'mt_gap_bp']);
s += `\nopportunity episodes 24h (${opps.length})\n` + tbl(oppClass, ['key', 'n', 'lasting_3s', 'total_s', 'med_dur_s', 'med_peak_bp', 'best_bp', 'med_depth_usd'])
  + '  top pairs\n' + tbl(oppPairs, ['key', 'n', 'lasting_3s', 'total_s', 'med_dur_s', 'med_peak_bp', 'best_bp', 'med_depth_usd']);
s += '\ngate\n' + tbl(out.gate, ['bucket', 'n', 'mean_bp', 'win', 'p_boot', 'half1', 'half2', 'orphan', 'verdict']);
s += '\nfunding carry (taker 4 legs; tracking only)\n' + tbl(carryRows, ['coin', 'kind', 'L', 'S', 'bp_h', 'apr_pct', 'cost_bp', 'payback_h', 'persist_pct', 'polls_24h', 'flag']);
s += `\nKRW premium ${krwSummary ? JSON.stringify(krwSummary) : '(none)'}\n` + tbl(out.krw_top, ['coin', 'ref', 'premium_bp', 'sigma', 'tau_s', 'n'])
  + '  lowest\n' + tbl(out.krw_bottom, ['coin', 'ref', 'premium_bp', 'sigma', 'tau_s', 'n'])
  + (krwMismatch.length ? `  name mismatch (excluded): ${krwMismatch.map((x) => `${x.coin} ${x.premium_bp}`).join(', ')}\n` : '');
process.stdout.write(s);
