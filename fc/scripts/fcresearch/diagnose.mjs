#!/usr/bin/env node
// §1 diagnosis of the old fcpaper engine. Reads the fcpaper event logs (read only), decomposes every
// closed trade into funding / price (mid move) / slippage / fees / residual, checks the accounting
// identity, and re-prices each funding settlement against the venue's public settled history where one
// exists (Bybit, Hyperliquid, Binance). Lighter / Extended have no public settled archive: marked
// unverifiable, never filled in. No keys, no orders, no writes outside the research store.
//   node scripts/fcresearch/diagnose.mjs [--offline]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from '../../lib/fcresearch/adapters.mjs';
import { writeJson, p, HOUR } from '../../lib/fcresearch/store.mjs';

const FCPAPER = process.env.FCPAPER_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcpaper');
const offline = process.argv.includes('--offline');
const r6 = (x) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(6));

function readEvents(run) {
  const f = path.join(FCPAPER, run, 'events.jsonl');
  if (!fs.existsSync(f)) return null;
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const SYM = (venue, canonical, legSymbol) => (venue === 'hyperliquid' ? (legSymbol || canonical) : canonical);
const settledCache = new Map();
async function settled(venue, sym, from, to) {
  const k = `${venue}|${sym}`;
  if (!settledCache.has(k)) {
    let rows = null, err = null;
    if (!offline && ADAPTERS[venue]?.funding) {
      try { rows = await ADAPTERS[venue].funding(sym, from - 24 * HOUR, to + 24 * HOUR); } catch (e) { err = String(e.message || e).slice(0, 120); }
    }
    settledCache.set(k, { rows, err });
  }
  return settledCache.get(k);
}

export function decompose(R) {
  // identity used by fcpaper: net = price + funding - fees - trim, price = mid_move - slip
  const price = R.price_usd ?? 0, fund = R.funding_usd ?? 0, fees = R.fees_usd ?? 0, slip = R.slip_usd ?? 0, trim = R.trim_usd ?? 0;
  const residual = (R.net_usd ?? 0) - (price + fund - fees - trim);
  const priceResidual = price - ((R.mid_move_usd ?? 0) - slip);
  return { net: R.net_usd, mid_move: R.mid_move_usd, slip, fees, funding: fund, funding_verified: R.funding_verified_usd, funding_estimate: R.funding_estimate_usd, trim, residual, price_residual: priceResidual };
}

async function diagnoseRun(run) {
  const ev = readEvents(run);
  if (!ev) return null;
  const opens = new Map(ev.filter((e) => e.type === 'trade_open').map((e) => [e.trade_id, e]));
  const funds = ev.filter((e) => e.type === 'funding');
  const trades = [];
  for (const c of ev.filter((e) => e.type === 'trade_closed')) {
    const o = opens.get(c.trade_id); const R = c.realized || {};
    const d = decompose(R);
    const fl = funds.filter((f) => f.trade_id === c.trade_id);
    const legs = [];
    for (const f of fl) {
      const venue = f.venue, side = f.leg === 'long' ? 1 : -1;
      const legSym = o?.legs?.[f.leg]?.symbol;
      const sym = SYM(venue, o?.canonical, legSym);
      let check = { status: 'no_public_archive' };
      if (ADAPTERS[venue]) {
        const s = await settled(venue, sym, o?.T ?? f.S, c.T);
        if (!s.rows) check = { status: offline ? 'skipped_offline' : 'fetch_failed', err: s.err };
        else {
          const hit = s.rows.find((r) => Math.abs(r[0] - f.S) < 60_000);
          if (!hit) check = { status: 'no_settlement_at_time', note: 'venue did not settle at this hour (interval differs from what the engine scheduled)' };
          else {
            const amt = -side * hit[1] * f.notional_usd;
            check = { status: 'settled', settled_rate: hit[1], settled_amount_usd: r6(amt), diff_usd: r6(f.amount_usd - amt) };
          }
        }
      }
      legs.push({ S: new Date(f.S).toISOString(), leg: f.leg, venue, sym, class: f.class, rate: f.rate, amount_usd: r6(f.amount_usd), ...check });
    }
    // settlements the venue actually paid that the engine never booked (interval mismatch)
    const missed = [];
    for (const legName of ['long', 'short']) {
      const venue = o?.legs?.[legName]?.venue; if (!ADAPTERS[venue]) continue;
      const sym = SYM(venue, o?.canonical, o?.legs?.[legName]?.symbol);
      const s = settledCache.get(`${venue}|${sym}`); if (!s?.rows) continue;
      const side = legName === 'long' ? 1 : -1, notional = o.legs[legName].entry?.notional_usd ?? 1000;
      for (const r of s.rows) if (r[0] > o.T && r[0] <= c.T && !fl.some((f) => f.leg === legName && Math.abs(f.S - r[0]) < 60_000)) missed.push({ S: new Date(r[0]).toISOString(), leg: legName, venue, rate: r[1], amount_usd: r6(-side * r[1] * notional) });
    }
    const verifiable = legs.filter((l) => l.status === 'settled');
    const fundingRecomputed = verifiable.reduce((a, l) => a + l.settled_amount_usd, 0) + missed.reduce((a, m) => a + m.amount_usd, 0);
    const unverifiable = legs.filter((l) => l.status !== 'settled');
    trades.push({
      trade_id: c.trade_id, canonical: o?.canonical, long: o?.long_venue, short: o?.short_venue, hold_h: R.held_h, reason: c.reason,
      decomposition: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, r6(v)])),
      expected_net_usd: r6(R.expected_net_usd), error_usd: r6(R.error_usd), fill_basis: R.fill_basis, funding_basis: R.funding_basis,
      entry_px_gap_bps: r6(o?.entry_px_gap_bps), expected_cost_bps: r6(o?.expected?.cost?.cost_bps), expected_funding_usd: r6(o?.expected?.funding_usd),
      funding_events: legs.length, funding_by_class: legs.reduce((a, l) => ((a[l.class] = (a[l.class] || 0) + 1), a), {}),
      funding_check: { settled_public: verifiable.length, unverifiable: unverifiable.length, missed_settlements: missed.length,
        engine_amount_on_verifiable_usd: r6(verifiable.reduce((a, l) => a + l.amount_usd, 0)), public_amount_on_verifiable_usd: r6(fundingRecomputed),
        unverifiable_amount_usd: r6(unverifiable.reduce((a, l) => a + l.amount_usd, 0)) },
      legs, missed,
    });
  }
  const sum = (f) => trades.reduce((a, t) => a + (f(t) ?? 0), 0);
  const rej = ev.filter((e) => e.type === 'signal_rejected');
  const reasons = {};
  for (const e of rej) for (const r of (e.reasons || (e.reason ? [e.reason] : []))) reasons[r] = (reasons[r] || 0) + 1;
  return {
    run, trades_n: trades.length,
    totals: { net: r6(sum((t) => t.decomposition.net)), mid_move: r6(sum((t) => t.decomposition.mid_move)), slip: r6(sum((t) => t.decomposition.slip)), fees: r6(sum((t) => t.decomposition.fees)),
      funding: r6(sum((t) => t.decomposition.funding)), residual: r6(sum((t) => t.decomposition.residual)), expected: r6(sum((t) => t.expected_net_usd)) },
    identity_ok: trades.every((t) => Math.abs(t.decomposition.residual) < 1e-6 && Math.abs(t.decomposition.price_residual) < 1e-6),
    funding_events: funds.length, funding_by_class: funds.reduce((a, f) => ((a[f.class] = (a[f.class] || 0) + 1), a), {}),
    funding_public_check: { settled: sum((t) => t.funding_check.settled_public), unverifiable: sum((t) => t.funding_check.unverifiable), missed: sum((t) => t.funding_check.missed_settlements),
      engine_usd: r6(sum((t) => t.funding_check.engine_amount_on_verifiable_usd)), public_usd: r6(sum((t) => t.funding_check.public_amount_on_verifiable_usd)) },
    net_if_only_price: r6(sum((t) => t.decomposition.mid_move - t.decomposition.slip - t.decomposition.fees)),
    rejections: { n: rej.length, reasons },
    trades,
  };
}

// run only when executed directly (tests import decompose without touching the network)
if (import.meta.url === `file://${process.argv[1]}`) {
  const runs = ['replay/auto', 'forward'];
  const out = { built_at: new Date().toISOString(), source: FCPAPER, runs: [] };
  for (const r of runs) { const d = await diagnoseRun(r); if (d) out.runs.push(d); }
  const sumPath = path.join(FCPAPER, 'replay/auto/summary.json');
  if (fs.existsSync(sumPath)) {
    const s = JSON.parse(fs.readFileSync(sumPath, 'utf8'));
    out.old_summary = { signals: s.metrics?.signals, cfg: { fill_mode: s.cfg?.fill_mode, leg_notional_usd: s.cfg?.leg_notional_usd, holds_h: s.cfg?.holds_h } };
  }
  const dqPath = path.join(FCPAPER, 'dq.json');
  if (fs.existsSync(dqPath)) {
    const dq = JSON.parse(fs.readFileSync(dqPath, 'utf8'));
    out.quote_coverage = dq.venues?.map((v) => ({ venue: v.venue, quote_share_7d: r6(v.quote_share_7d), funding_share_7d: v.funding_share_7d, depth_assets: v.depth_assets, reading_vs_settled: v.reading_vs_settled, settled_latest: v.settled_latest }));
  }
  const file = p('diagnosis.json');
  writeJson(file, out);
  for (const r of out.runs) {
    console.log(`== ${r.run}: trades ${r.trades_n}, identity ${r.identity_ok ? 'ok' : 'BROKEN'}`);
    console.log(' totals', JSON.stringify(r.totals));
    console.log(' funding classes', JSON.stringify(r.funding_by_class), 'public check', JSON.stringify(r.funding_public_check));
    console.log(' net if only price+costs', r.net_if_only_price, ' rejections', r.rejections.n);
    for (const t of r.trades) console.log(`  ${t.canonical} ${t.long}/${t.short} net ${t.decomposition.net} = move ${t.decomposition.mid_move} - slip ${t.decomposition.slip} - fees ${t.decomposition.fees} + fund ${t.decomposition.funding} | pub ${t.funding_check.settled_public}/${t.funding_events} eng ${t.funding_check.engine_amount_on_verifiable_usd} pub$ ${t.funding_check.public_amount_on_verifiable_usd} missed ${t.funding_check.missed_settlements}`);
  }
  console.log('wrote', file);
}
