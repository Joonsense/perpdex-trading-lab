#!/usr/bin/env node
// Trade journal (lib/fcjournal): when and why every entry happened. Paper; nothing here orders.
//   node scripts/fcjournal.mjs add --sym BTC --venue lighter --side long --usd 20 --why "<왜>" --exit "<언제 나오나>" [--strategy id] [--source manual|agent] [--px 62500] [--tags a,b]
//   node scripts/fcjournal.mjs close <id> --px 63000 [--reason tp]   (or --pnl-bps 12)
//   node scripts/fcjournal.mjs note <id> "<메모>"
//   node scripts/fcjournal.mjs sync          import desk.jsonl, paper_live, paper_real (dedup by id)
//   node scripts/fcjournal.mjs sync-real     real fills only (launchd fcjournal-real, every 10 minutes)
//   node scripts/fcjournal.mjs stats [--by source|strategy|label|venue|sym]
//   node scripts/fcjournal.mjs list [--open] [--source manual] [--n 20]
//   node scripts/fcjournal.mjs db [--n 30]         unified journal ~/.perpdex-lab/journal.db: per book summary + recent trades
//   node scripts/fcjournal.mjs memo <trade_id> "<메모>"   append a memo row to journal.db (append-only)
//   node scripts/fcjournal.mjs why [--n 20]        entries/exits/attribution (why-1): context, MFE/MAE, pnl split, cause tags
//   node scripts/fcjournal.mjs weekly [--write]    weekly report + filter proposals (60/40 PASS_RULE) -> proposals.json 승인 대기
//   node scripts/fcjournal.mjs proposals           list proposals (never applied automatically)
//   node scripts/fcjournal.mjs costs               measured round trip per venue -> scalp/cost_measured.json (sync-real does it hourly)
//   node scripts/fcjournal.mjs real [--page 1] [--per 20] [--venue lighter] [--source strategy|test|manual] [--status closed|open]   실거래 거래내역 (real_fills, sync 가 누적)
// sync also appends every book (fcopp paper·paper_live·paper_real·desk, fcgrid forward, obs_prem, fcunlock, fcvault) to journal.db,
// then writes why rows for new and newly closed trades plus REJECT rows (desk size guard, exec size guard and order rejections),
// and refreshes venue_specs.json when it is older than a day (size guard minimums).
// Files: $FCOPP_DIR/journal/{entries.json, events.jsonl, validated.json}. validated.json = strategy ids that passed
// PASS_RULE (empty today); anything else is labelled 재량.
import fs from 'node:fs';
import { fp, readJ, writeJ, appendL, readL, lock } from '../lib/fcopp/store.mjs';
import { takerOf, SPOT_TAKER_BPS } from '../lib/fcopp/config.mjs';
import os from 'node:os';
import path from 'node:path';
import { openDb, append, memo, summary, recent, fromFcopp, fromDesk, fromFcgrid, fromObsPrem, fromUnlock, fromVault, fromExec, orphanCloses, JOURNAL_DB } from '../lib/fcjournal/db.mjs';
import { newEntry, closeEntry, fromDeskEvents, fromBook, merge, stats } from '../lib/fcjournal/journal.mjs';
import { whyPending, appendWhy, whyRows, rejectRows, tagCounts, appendIssues, issueRows } from '../lib/fcjournal/db.mjs';
import { journalRows as mctlRows } from '../lib/fcopp/manual-control.mjs';
import { issuesFromExec, topIssues, ISSUES } from '../lib/fcjournal/issues.mjs';
import { WHY_RULES, analyse, loadSeries, rejectsFromDesk, rejectsFromExec } from '../lib/fcjournal/why.mjs';
import { proposals, breakdown, mergeProposals, weeklyText, WEEKLY, FEATURES, flagsOf } from '../lib/fcjournal/weekly.mjs';
import { buildVerdict, verdictMd } from '../lib/fcjournal/verdict.mjs';
import { COST_FILE, costRecord } from '../lib/fcscalp/costs.mjs';
import { syncReal, loadContext, roundTrips, readFills, ensureSchema, tripsPage, spotPairNames, FILLS_VERSION } from '../lib/fcreal/fills.mjs';
import { REAL_DIRS } from '../lib/fcreal/real.mjs';

const J = (...a) => fp('journal', ...a);
const argv = process.argv.slice(2);
const opt = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const die = (m) => { console.error(m); process.exit(1); };

// verdict inputs: real fills + why rows (read only) and the paper books of this month and the one before, so the
// measured cost does not reset on the 1st of a month
async function verdictReport(month = null) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(opt('--db', JOURNAL_DB), { readOnly: true });
  const rows = whyRows(db);
  const fills = db.prepare('SELECT venue, kind, usd, fee_usd, is_taker, at FROM real_fills').all();
  db.close();
  const cur = month || new Date().toISOString().slice(0, 7);
  const d = new Date(`${cur}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1);
  const months = month ? [cur] : [d.toISOString().slice(0, 7), cur];
  const SC = fp('scalp');
  const ALL = 1e7;   // readL keeps the last 2000 rows by default; the verdict needs the whole month
  const book = (dir) => months.flatMap((m) => readL(path.join(dir, `trades-${m}.jsonl`), ALL));
  const paperByVenue = { hyperliquid: book(SC) };
  for (const v of ['lighter', 'extended', 'binance', 'bybit', 'pacifica', 'ondo']) paperByVenue[v] = book(path.join(SC, v));
  const d2 = readJ(fp('dir2', 'state.json'));
  return buildVerdict({
    scalp: { state: readJ(path.join(SC, 'state.json')), paperByVenue, dirRows: readL(fp('dir_trades.jsonl'), ALL), dir2Cell: d2?.cells?.[0]?.id, dir2Trades: (d2?.cells?.[0]?.oos_trades || []).map((t) => ({ t_in: (t.ts_in ?? t.t) * 1000, net_bp: t.bps })) },
    journal: { rows, fills }, proposals: readJ(J('proposals.json'))?.items || [],
    cfg: { takerOf, spotTaker: SPOT_TAKER_BPS, features: FEATURES, flagsOf },
  });
}
async function writeCosts() {
  const rec = costRecord((await verdictReport()).cost);
  writeJ(COST_FILE(), rec);
  return rec;
}
fs.mkdirSync(J(), { recursive: true });
const load = () => readJ(J('entries.json'), { entries: [] })?.entries || [];
const save = (entries) => writeJ(J('entries.json'), { version: 'journal-1', at: new Date().toISOString(), entries });
const validated = () => readJ(J('validated.json'), { strategies: [] })?.strategies || [];

async function quoteOf(venue, sym) {
  if (argv.includes('--no-quote')) return null;
  try {
    const { quotes, known } = await import('../lib/fccomp/venues.mjs');
    if (!known(venue)) return null;
    const { quotes: q } = await quotes({ [venue]: [sym] }, { onDemand: true });
    const x = q[venue]?.[sym];
    return x && x.bid > 0 && x.ask > 0 ? { bid: x.bid, ask: x.ask } : null;
  } catch { return null; }
}

const SS = path.join(os.homedir(), '.perpdex-lab');
const FCGRID = process.env.FCGRID_DIR || path.join(SS, 'fcgrid');
const UNLOCK = process.env.FCUNLOCK_BOOK || path.join(SS, 'fcresearch', 'forward', 'unlock', 'book.json');
const BOOKS = [
  ['fcopp_paper', () => fromFcopp(readJ(fp('paper.json')), 'fcopp_paper')],
  ['fcopp_live', () => fromFcopp(readJ(fp('paper_live.json')), 'fcopp_live')],
  ['fcopp_real', () => fromFcopp(readJ(fp('paper_real.json')), 'fcopp_real')],
  ['fcopp_exec', () => fromExec(readJ(fp('exec_book.json')))],
  ['fcopp_desk', () => fromDesk(readL(fp('desk.jsonl'), 1e6))],
  ['fcgrid_forward', () => fromFcgrid(readJ(path.join(FCGRID, 'forward.json')))],
  ['obs_prem', () => fromObsPrem(readJ(path.join(FCGRID, 'obs_prem.json')))],
  ['fcunlock', () => fromUnlock(readJ(UNLOCK))],
  ['fcvault', () => fromVault(readJ(fp('vault_park.json')))],
  ['manual_variational_control', () => mctlRows(readJ(fp('manual_control.json')))],
];

try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch {}

// why rows for every trade still missing them (needs DATABASE_URL for market context; without it nothing is written)
async function whySync(db) {
  const pending = whyPending(db, WHY_RULES.version);
  const deskRej = rejectsFromDesk(readL(fp('desk.jsonl'), 1e6)), execRej = rejectsFromExec(readL(fp('exec.jsonl'), 1e6));
  const rej = appendWhy(db, [...deskRej, ...execRej].map((r) => ({ entry: r, exit: r.exit })));
  if (!pending.length) return { pending: 0, rejects: rej.exits };
  if (!process.env.DATABASE_URL) return { pending: pending.length, skipped: 'DATABASE_URL 없음', rejects: rej.exits };
  const { db: pg } = await import('../lib/fcopp/load.mjs');
  const sql = pg();
  try {
    const { S, data_start, latest } = await loadSeries(sql, pending);
    const ub = readJ(UNLOCK) || {};
    const unlocks = [...Object.values(ub.open || {}), ...(ub.closed || [])].map((e) => ({ coin: e.symbol ?? e.sym, t: Date.parse(e.ev_day) })).filter((u) => u.coin && Number.isFinite(u.t));
    const now = Date.now();
    const n = appendWhy(db, pending.map((t) => analyse(t, S, { unlocks, data_start }, now)));
    return { pending: pending.length, ...n, rejects: rej.exits, market_latest: latest };
  } finally { await sql.end({ timeout: 5 }); }
}

// venue minimums for the size guard, once a day (same file and rule as fcopp-scan's run.mjs)
// real venue fills (read only; never places orders). lighter·extended via the signing sidecar, HL via public info on the master address.
async function realCall(venue, since) {
  if (venue === 'hyperliquid') {
    const m = readJ(path.join(REAL_DIRS.fcopp, 'hl_master.json'));
    const user = m?.master ?? m?.address;
    if (!user) return { error: 'hl_master.json 없음' };
    const { hlInfo } = await import('../lib/hl-info.mjs');
    return { fills: await hlInfo({ type: 'userFillsByTime', user, startTime: Math.max(0, since), aggregateByTime: false }) };
  }
  const { sidecar } = await import('../lib/fcopp/exec.mjs');
  const r = await sidecar({ venue, cmd: 'fills', since_ms: since }, { timeout: 90_000 });
  if (!r?.ok && !r?.result) return { error: r?.error || 'sidecar 실패' };
  return { fills: r.result?.fills || [] };
}
// real funding (owner 2026-11-22 누적수익): HL userFunding on the master address, one read per sync run (no loop)
async function fundingCall(venue, since) {
  if (venue !== 'hyperliquid') return { error: 'funding read not built for ' + venue };
  const m = readJ(path.join(REAL_DIRS.fcopp, 'hl_master.json'));
  const user = m?.master ?? m?.address;
  if (!user) return { error: 'hl_master.json 없음' };
  const { hlInfo } = await import('../lib/hl-info.mjs');
  return { rows: await hlInfo({ type: 'userFunding', user, startTime: Math.max(0, since) }) };
}
const realCtx = () => loadContext(REAL_DIRS.fcopp, REAL_DIRS.venuecheck);

async function specsRefresh() {
  const { fetchSpecs, MINORDER } = await import('../lib/fcopp/minorder.mjs');
  const f = fp('venue_specs.json'), old = readJ(f), now = Date.now();
  if (old?.at && now - old.at < (MINORDER.max_age_h - 2) * 3600e3) return 'fresh';
  try {
    const fresh = await fetchSpecs({ now });
    for (const [v, m] of Object.entries(old?.venues ?? {})) if (!fresh.venues[v]) fresh.venues[v] = m; // one venue down: keep its last spec
    if (!Object.keys(fresh.venues).length) throw new Error(fresh.errors.join('; ') || 'empty');
    writeJ(f, fresh);
    return `refreshed ${Object.entries(fresh.venues).map(([v, m]) => `${v}=${Object.keys(m).length}`).join(' ')} errors=${fresh.errors.length}`;
  } catch (err) { return `실패 ${err.message} (이전 캐시 유지)`; }
}

const cmd = argv[0];
const WRITES = ['add', 'close', 'note', 'sync', 'sync-real'];
const l = WRITES.includes(cmd) ? lock('journal.lock') : null;
if (WRITES.includes(cmd) && !l) die('another journal write holds the lock');
try {
  if (cmd === 'add') {
    const venue = opt('--venue'), sym = (opt('--sym') || '').toUpperCase();
    const quote = await quoteOf(venue, sym);
    const t = venue === 'spot' ? { bps: SPOT_TAKER_BPS, basis: 'assumed' } : takerOf(venue);
    let e;
    try { e = newEntry({ source: opt('--source', 'manual'), sym, venue, side: opt('--side'), usd: opt('--usd'), why: opt('--why'), exit_plan: opt('--exit'),
      strategy: opt('--strategy'), entry_px: opt('--px'), tags: opt('--tags') ? opt('--tags').split(',') : [] },
    { validated: validated(), quote, costBps: 2 * t.bps }); } catch (err) { die(err.message); }
    e.cost_basis = t.basis;
    const all = load();
    if (all.some((x) => x.id === e.id)) die(`${e.id} exists`);
    save([...all, e]); appendL(J('events.jsonl'), { at: new Date().toISOString(), kind: 'add', id: e.id });
    console.log(`added ${e.id} | ${e.label} | px ${e.entry_px ?? '시세 없음'}${e.spread_bps != null ? ` spread ${e.spread_bps}bp` : ''} | 왕복 비용 추정 ${e.cost_bps}bp (${e.cost_basis})`);
  } else if (cmd === 'close') {
    const all = load(), i = all.findIndex((x) => x.id === argv[1]);
    if (i < 0) die(`${argv[1]}: not found`);
    let px = opt('--px') != null ? Number(opt('--px')) : null;
    if (px == null && opt('--pnl-bps') == null) { const q = await quoteOf(all[i].venue, all[i].sym); px = q ? (all[i].side === 'short' ? q.ask : q.bid) : null; }
    all[i] = closeEntry(all[i], { px, pnl_bps: opt('--pnl-bps') != null ? Number(opt('--pnl-bps')) : null, reason: opt('--reason') });
    save(all); appendL(J('events.jsonl'), { at: new Date().toISOString(), kind: 'close', id: all[i].id, pnl_bps: all[i].pnl_bps });
    console.log(`closed ${all[i].id}: ${all[i].pnl_bps}bp ($${all[i].pnl_usd}) after ${all[i].held_h}h`);
  } else if (cmd === 'note') {
    const all = load(), e = all.find((x) => x.id === argv[1]);
    if (!e) die(`${argv[1]}: not found`);
    e.note = argv.slice(2).join(' '); save(all); console.log(`note saved on ${e.id}`);
  } else if (cmd === 'sync') {
    const incoming = [...fromDeskEvents(readL(fp('desk.jsonl'), 1e6)), ...fromBook(readJ(fp('paper_live.json')), 'paper_live'), ...fromBook(readJ(fp('paper_real.json')), 'paper_real')];
    const r = merge(load(), incoming);
    save(r.entries);
    if (r.added || r.updated) appendL(J('events.jsonl'), { at: new Date().toISOString(), kind: 'sync', added: r.added, updated: r.updated });
    console.log(`sync: +${r.added} new, ${r.updated} updated, ${r.entries.length} total`);
    const db = await openDb();
    const per = {};
    for (const [name, fn] of BOOKS) {
      try {
        const rows = fn();
        per[name] = `${append(db, rows)}/${rows.length}`;
        // fcopp books hold their whole history; an open row they no longer know is closed MANUAL (orphanCloses)
        if (['fcopp_paper', 'fcopp_live', 'fcopp_real'].includes(name) && rows.length) { const gone = orphanCloses(db, name, rows); if (gone.length) per[name] += ` 사라짐 닫음 ${append(db, gone)}`; }
      } catch (err) { per[name] = `실패 ${err.message}`; }
    }
    console.log(`journal.db ${JOURNAL_DB}: ${Object.entries(per).map(([k, v]) => `${k} +${v}`).join(', ')}`);
    try { console.log(`why ${WHY_RULES.version}: ${JSON.stringify(await whySync(db))}`); } catch (err) { console.log(`why 실패: ${err.message}`); }
    try { const rows = issuesFromExec(readL(fp('exec.jsonl'), 1e6)); console.log(`issues ${ISSUES.version}: +${appendIssues(db, rows)}/${rows.length}`); } catch (err) { console.log(`issues 실패: ${err.message}`); }
    if (!argv.includes('--no-real')) {
      try { // HL spot pair names (free info call) so stable/stable swaps read as conversions, not trades
        const { hlInfo } = await import('../lib/hl-info.mjs');
        const names = spotPairNames(await hlInfo({ type: 'spotMeta' }));
        if (Object.keys(names).length) writeJ(fp('hl_spot_pairs.json'), names);
      } catch (err) { console.log(`spot pairs 실패: ${err.message}`); }
    }
    if (!argv.includes('--no-real')) { try { console.log(`real ${FILLS_VERSION}: ${JSON.stringify(await syncReal(db, { call: realCall, ctx: realCtx() }))}`); } catch (err) { console.log(`real 실패: ${err.message}`); } }
    db.close();
    if (!argv.includes('--no-specs')) console.log(`venue_specs: ${await specsRefresh()}`);
  } else if (cmd === 'sync-real') {
    // real fills only, every 10 minutes (launchd fcjournal-real): a position the venue closed (liquidation, ADL, by hand)
    // leaves 보유 중 in the TUI within minutes instead of at the hourly full sync
    const db = await openDb();
    try { console.log(`real ${FILLS_VERSION}: ${JSON.stringify(await syncReal(db, { call: realCall, ctx: realCtx() }))}`); }
    catch (err) { console.log(`real 실패: ${err.message}`); process.exitCode = 1; }
    // funding for the cumulative profit (lib/fcreal/cum.mjs); a failure here never fails the fills sync
    try { const { syncFunding, CUM_VERSION } = await import('../lib/fcreal/cum.mjs'); console.log(`funding ${CUM_VERSION}: ${JSON.stringify(await syncFunding(db, { call: fundingCall }))}`); }
    catch (err) { console.log(`funding 실패: ${err.message}`); }
    finally { db.close(); }
    // C4: refresh the measured cost table once an hour (fcscalp switches a venue to its measured cost at 20 trips)
    try {
      const st = (() => { try { return fs.statSync(COST_FILE()).mtimeMs; } catch { return 0; } })();
      if (Date.now() - st > 3_600_000) { const c = await writeCosts(); console.log(`costs ${c.version}: ${Object.entries(c.rows).map(([v, r]) => `${v} ${r.status} ${r.trips}건`).join(', ')}`); }
    } catch (err) { console.log(`costs 실패: ${err.message}`); }
  } else if (cmd === 'real') {
    const db = await openDb();
    try {
      ensureSchema(db);
      const pg = tripsPage(roundTrips(readFills(db), realCtx()), { page: opt('--page', 1), per: opt('--per', 20), venue: opt('--venue'), source: opt('--source'), status: opt('--status'), all: argv.includes('--all') });
      console.log(`실거래 ${pg.total}건 | ${pg.page}/${pg.pages} 페이지 | ${pg.all ? '전체' : `2026-11-20 부터 (이전 ${pg.hidden_before}건은 --all)`}`);
      for (const t of pg.rows) console.log(`${new Date(t.opened_at).toISOString().slice(0, 16)} ${t.venue} ${t.pair ?? t.sym} ${t.side} ${t.source} | ${t.size} @ ${t.entry_px} → ${t.exit_px ?? '보유'} | ${t.reason_ko} | 순손익 $${t.net_usd ?? '-'} (${t.net_bps ?? '-'}bp)`);
      for (const r of pg.analysis.by_source) console.log(`  출처 ${r.k}: ${r.n}건 승률 ${r.win_pct}% 순손익 $${r.net_usd} 평균 ${r.mean_bps}bp`);
    } finally { db.close(); }
  } else if (cmd === 'memo') {
    const db = await openDb();
    try { memo(db, argv[1], argv.slice(2).join(' ')); console.log(`memo appended on ${argv[1]}`); } catch (err) { die(err.message); } finally { db.close(); }
  } else if (cmd === 'db') {
    const db = await openDb();
    console.log('ledger\tstrategy\tgroup\tn\topen\tclosed\twin%\tmean_bp\tmean_r/p');
    for (const r of summary(db)) console.log([r.ledger, r.strategy, r.grp ?? '', r.n, r.open, r.closed, r.win_pct ?? '-', r.mean_bp ?? '-', r.mean_rp ?? '-'].join('\t'));
    console.log('');
    for (const t of recent(db, Number(opt('--n', 30)))) console.log(`${(t.exit_at || t.entry_at || '').slice(0, 16)} ${t.status.padEnd(6)} ${t.ledger} ${t.strategy} ${t.coin} ${t.venue} ${t.side ?? ''} | 예측 ${t.pred_edge_bp ?? '-'} 비용 ${t.exp_cost_bp ?? '-'} | ${t.exit_reason ?? ''} ${t.realized_bp ?? ''}${t.memo ? ` | ${t.memo}` : ''}`);
    db.close();
  } else if (cmd === 'why') {
    const db = await openDb();
    for (const r of whyRows(db).slice(-Number(opt('--n', 20))).reverse()) {
      const c = r.entry_ctx;
      console.log(`${(r.exit_at || '').slice(0, 16)} ${r.ledger}/${r.strategy} ${r.coin} ${r.venue} | 청산 ${r.reason} | ${r.realized_bp}bp = 신호 ${r.signal_bp} 수수료 ${r.fee_bp} 슬리피지 ${r.slip_bp} 펀딩 ${r.funding_bp} 타이밍 ${r.timing_bp} | MFE ${r.mfe_bp ?? '-'} MAE ${r.mae_bp ?? '-'} | ${r.tags.join(',')}`);
      console.log(`    진입 근거 예측 ${r.pred_edge_bp ?? '-'}bp 비용 ${r.exp_cost_bp ?? '-'}bp${c ? ` | 1h ${c.vol_1h_bp}bp 24h ${c.vol_24h_bp}bp 펀딩 ${c.funding_1h_bp}bp OI24 ${c.oi_chg_24h_pct}% 스프레드 ${c.spread_bps} BTC1h ${c.btc_1h_bp}${c.flags.length ? ` ${c.flags.join(',')}` : ''}` : ' | 시장 데이터 없음'}`);
    }
    console.log('\ntag\tn\tmean_bp'); for (const t of tagCounts(db)) console.log(`${t.tag}\t${t.n}\t${t.mean_bp}`);
    db.close();
  } else if (cmd === 'weekly') {
    const db = await openDb();
    const at = new Date().toISOString();
    const rows = whyRows(db), rejects = rejectRows(db), issues = topIssues(issueRows(db, new Date(Date.parse(at) - 7 * 86_400_000).toISOString()));
    db.close();
    const props = proposals(rows, at);
    const rep = { version: WEEKLY.version, rules: WHY_RULES.version, at, n: rows.length, breakdown: breakdown(rows), proposals: props, rejects, issues };
    const text = weeklyText(rep);
    console.log(text);
    if (argv.includes('--write')) {
      const f = J('proposals.json');
      writeJ(f, { version: WEEKLY.version, at, note: '승인 대기 = 사람 결정 전. 자동 적용 없음.', items: mergeProposals(readJ(f), props) });
      const day = at.slice(0, 10);
      fs.mkdirSync(J('weekly'), { recursive: true });
      fs.writeFileSync(J('weekly', `${day}.md`), text + '\n');
      writeJ(J('weekly', `${day}.json`), rep);
      console.log(`\nwrote ${f} and ${J('weekly', `${day}.md`)}`);
    }
  } else if (cmd === 'proposals') {
    const p = readJ(J('proposals.json'));
    if (!p?.items?.length) console.log('제안 없음 (weekly --write 먼저)');
    for (const x of p?.items || []) console.log(`${x.status} | ${x.after.pass ? 'PASS' : '불통과'} | ${x.strategy} ${x.rule} | 빠지는 ${x.removed.n}건 평균 ${x.removed.mean_bp}bp | 남는 평균 ${x.before.mean_bp} → ${x.after.mean_bp}bp`);
  } else if (cmd === 'verdict') {
    // fc-plan stage 2: re-judge every strategy cell with measured costs (read only; --write writes docs/fc-plan/02-verdict.md, --json dumps)
    const rep = await verdictReport(opt('--month'));
    if (argv.includes('--json')) { console.log(JSON.stringify({ ...rep, cells: rep.cells.map(({ trades, ...c }) => c) }, null, 1)); }
    else {
      const md = verdictMd(rep);
      console.log(md);
      if (argv.includes('--write')) { const f = opt('--out', 'docs/fc-plan/02-verdict.md'); fs.writeFileSync(f, md + '\n'); console.log(`\nwrote ${f}`); }
    }
  } else if (cmd === 'costs') {
    // fc-plan C4: measured round trip per venue -> FCOPP/scalp/cost_measured.json (fcscalp reads it every minute)
    console.log(JSON.stringify(await writeCosts(), null, 1));
  } else if (cmd === 'stats') {
    const by = opt('--by', 'source');
    const rows = stats(load(), by);
    console.log(`${by}\tn\topen\tclosed\twin%\tmean_bp\tsum_usd`);
    for (const r of rows) console.log(`${r.key}\t${r.n}\t${r.open}\t${r.closed}\t${r.win_pct ?? '-'}\t${r.mean_bp ?? '-'}\t${r.sum_usd}`);
  } else if (cmd === 'list') {
    let rows = load();
    if (argv.includes('--open')) rows = rows.filter((e) => e.status === 'open');
    if (opt('--source')) rows = rows.filter((e) => e.source === opt('--source'));
    for (const e of rows.slice(-Number(opt('--n', 20)))) console.log(`${e.entry_at?.slice(0, 16)} ${e.status.padEnd(6)} ${e.source.padEnd(10)} ${e.sym} ${e.venue} ${e.side} $${e.usd ?? '?'} | ${e.why}${e.pnl_bps != null ? ` | ${e.pnl_bps}bp` : ''}${e.note ? ` | 메모 ${e.note}` : ''}`);
  } else {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split("\n").slice(1, 20).join('\n'));
  }
} finally { if (l) l(); }
