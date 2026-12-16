#!/usr/bin/env node
// Variational manual signal control group recorder, mctl-1 (lib/fcopp/manual-control.mjs has the rules).
//   node scripts/fcopp/manual-control.mjs            one pass: take every due +5m / +30m / +4h checkpoint (launchd every 60 s)
//   node scripts/fcopp/manual-control.mjs status     book summary and the alert gate
// Public read only endpoints, no keys, no orders. Writes FCOPP_DIR/manual_control.json (book), manual_control.jsonl
// (one line per checkpoint) and the unified journal (~/.perpdex-lab/journal.db, ledger manual_variational_control).
// Signals older than the book's start are not followed: their +5m entry can no longer be observed.
import { fp, readJ, writeJ, appendL, readL, lock } from '../../lib/fcopp/store.mjs';
import { MCTL, newRecord, newSignals, due, snapAt, applySnap, giveUp, variationalRfq, controlGate, dailyStats, journalRows } from '../../lib/fcopp/manual-control.mjs';
import { paradexQuotes, variationalQuotes, extendedQuotes, bybitQuotes, lighterQuote } from '../../lib/fcopp/livebook.mjs';
import { fetchExtended, fetchLighter, lighterSpread } from '../../lib/venues.mjs';

const BOOK = fp('manual_control.json'), LOG = fp('manual_control.jsonl');
const UA = { accept: 'application/json', 'user-agent': 'perpdex-lab/1' };
const getJ = async (url) => { const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30_000) }); if (!r.ok) throw new Error(`${url.split('?')[0]} ${r.status}`); return r.json(); };
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

// quotes for the venues and coins that are due, fetched once per pass
async function fetchQuotes(need, bybitSyms) {
  const venues = new Set([...need].map((k) => k.split('|')[0]));
  const coins = (v) => [...need].filter((k) => k.startsWith(`${v}|`)).map((k) => k.split('|')[1]);
  const out = new Map(), errors = [];
  let vstats = null;
  const put = (qs) => { for (const x of qs || []) if (x?.bid > 0 && x?.ask > 0) out.set(`${x.venue}|${x.c}`, x); };
  const job = async (v, f) => { try { await f(); } catch (e) { errors.push(`${v}: ${String(e?.message || e).slice(0, 120)}`); } };
  await Promise.all([
    venues.has('variational') && job('variational', async () => { vstats = await getJ('https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats'); put(variationalQuotes(vstats, Date.now())); }),
    venues.has('paradex') && job('paradex', async () => { const j = await getJ('https://api.prod.paradex.trade/v1/markets/summary?market=ALL'); put(paradexQuotes(j, Date.now())); }),
    venues.has('extended') && job('extended', async () => { const m = await fetchExtended(); put(extendedQuotes(m.markets, Date.now())); }),
    venues.has('bybit') && job('bybit', async () => {
      for (const sym of bybitSyms) {
        const j = await getJ(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(sym)}`);
        const t = j?.result?.list?.[0];
        if (t) put(bybitQuotes({ [sym]: { bid: Number(t.bid1Price), ask: Number(t.ask1Price) } }, Date.now()));
      }
    }),
    venues.has('lighter') && job('lighter', async () => {
      const lm = await fetchLighter(), want = new Set(coins('lighter'));
      for (const m of (lm.markets || []).filter((x) => want.has(x.canonical))) put([lighterQuote(m, await lighterSpread(m.market_id), Date.now())]);
    }),
    venues.has('hyperliquid') && job('hyperliquid', async () => { const { fetchHyperliquidQuotes } = await import('../../lib/fcopp/hlbook.mjs'); put((await fetchHyperliquidQuotes()).quotes); }),
  ].filter(Boolean));
  return { quotes: out, vstats, errors };
}

async function pass() {
  const release = lock('manualctl.lock');
  if (!release) { log('another pass holds the lock'); return; }
  try {
    const now = Date.now();
    const book = readJ(BOOK) || { version: MCTL.version, label: MCTL.label, started_at: now, records: [], skipped_old: 0 };
    const rows = readL(fp('manual.jsonl'), 1e6).filter((s) => !s.exit && (s.manual || []).includes('variational'));
    const fresh = newSignals(rows, book);
    for (const s of fresh) {
      if (s.at < book.started_at - 60_000) { book.skipped_old = (book.skipped_old || 0) + 1; book.records.push({ ...newRecord(s), status: 'skipped_old' }); continue; }
      book.records.push(newRecord(s));
    }
    const open = book.records.filter((r) => r.status === 'open');
    const work = open.map((r) => ({ r, hs: due(r, now) })).filter((x) => x.hs.length);
    let taken = 0, errors = [];
    if (work.length) {
      const need = new Set(['variational|*']), bybit = new Set(); // Variational stats always: the RFQ rides on every checkpoint
      for (const { r } of work) for (const L of [r.long, r.short]) { need.add(`${L.venue}|${r.c}`); if (L.venue === 'bybit') bybit.add(L.sym); }
      const f = await fetchQuotes(need, bybit);
      errors = f.errors;
      for (const { r, hs } of work) {
        const at = Date.now();
        const legs = { long: f.quotes.get(`${r.long.venue}|${r.c}`) || null, short: f.quotes.get(`${r.short.venue}|${r.c}`) || null };
        const vsym = [r.long, r.short].find((x) => x.venue === 'variational')?.sym;
        const rfq = f.vstats && vsym ? variationalRfq(f.vstats, vsym, at) : null;
        // one fresh snapshot serves every horizon due at once (a late pass); each keeps its own lag
        let x = r;
        for (const h of hs) {
          const snap = snapAt(r, h, at, legs, rfq);
          x = applySnap(x, snap, at);
          appendL(LOG, { id: r.id, ...snap });
          taken++;
        }
        Object.assign(r, x);
      }
    }
    for (const r of book.records) if (r.status === 'open') Object.assign(r, giveUp(r, now));
    book.updated_at = now;
    book.gate = controlGate(book);
    writeJ(BOOK, book);
    let jadd = 0;
    if (taken) {
      try { const { openDb, append } = await import('../../lib/fcjournal/db.mjs'); const db = await openDb(); jadd = append(db, journalRows(book)); db.close?.(); }
      catch (e) { errors.push(`journal: ${String(e?.message || e).slice(0, 120)}`); }
    }
    if (fresh.length || taken || errors.length) log(`new=${fresh.length} checkpoints=${taken} open=${book.records.filter((r) => r.status === 'open').length} journal+${jadd} gate=${book.gate.on ? 'on' : 'off'} days=${book.gate.days}/${MCTL.reenable.min_days} t=${book.gate.t ?? '-'}${errors.length ? ` errors=${errors.join('; ')}` : ''}`);
  } finally { release(); }
}

function status() {
  const book = readJ(BOOK);
  if (!book) { console.log('기록 없음'); return; }
  const by = {};
  for (const r of book.records) by[r.status] = (by[r.status] || 0) + 1;
  const s4 = dailyStats(book.records, 240), s30 = dailyStats(book.records, 30);
  console.log(JSON.stringify({ started_at: new Date(book.started_at).toISOString(), records: by, gate: controlGate(book),
    h30: { n: s30.n, days: s30.days, mean_daily_bp: s30.mean_daily_bp, t: s30.t }, h240: { n: s4.n, days: s4.days, mean_daily_bp: s4.mean_daily_bp, mean_pred_bp: s4.mean_pred_bp, t: s4.t } }, null, 2));
}

const cmd = process.argv[2] || 'pass';
if (cmd === 'status') status();
else await pass().catch((e) => { console.error(e); process.exitCode = 1; });
