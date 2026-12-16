// Real trade ledger view (owner 2026-11-20 "대시보드와 8077·8749 에는 실제 거래 진입한것들도 추가 ... 어떤 근거와 무엇으로
//들어갔는지도 반드시 파악"). Read only, deterministic, no keys, no network, no orders. Joins every source of real money:
//   strategy  = exec live entries and exits (FCOPP_DIR exec_book.json + exec.jsonl), each with its entry basis (exec.mjs entryBasis)
//   test      = venuecheck mainnet test orders (VENUECHECK_DIR/<venue>/<date>.mainnet.json), not strategy trades
//   balances  = newest read only watch line per venue (VENUECHECK_DIR/<venue>/watch.jsonl, every 3 h)
//   status    = exec mode, STOP, live approval, functional_ok per venue, real fill recorder (gaprec) summary
//   cadence   = how often each tracker runs, read from the launchd plists
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { VARIANTS } from '../fcgap/rec.mjs';

const HOME = os.homedir();
// STOP files that are present now: [{k, file, at, note}] (fctui banner on every tab, owner 12-07 "보자마자")
export function pausedRunners(dir = REAL_DIRS.fcopp) {
  const out = [];
  for (const [f, k] of PAUSE_FILES) {
    let t; try { t = fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { continue; }
    const m = t.match(/^(\S+)\s*(.*)$/s), at = m && !Number.isNaN(Date.parse(m[1])) ? Date.parse(m[1]) : null;
    out.push({ k, file: f, at, note: (at ? m[2] : t).split('\n')[0].trim() });
  }
  return out;
}
// mode files whose {mode:'live'} arms a real order path. None armed = live is off (a fresh install shows 꺼짐, not 켜짐).
export const MODE_FILES = [['exec.json', 'gap'], ['dir_exec.json', 'scalp'], ['vf4_mode.json', 'vf-4'], ['volfarm_live_mode.json', 'vf-3'], ['gaplive_mode.json', 'gr-3'], ['spexec.json', 'spot']];
export function liveArmed(dir = REAL_DIRS.fcopp) {
  const out = [];
  for (const [f, k] of MODE_FILES) {
    try { if (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))?.mode === 'live') out.push(k); } catch {}
  }
  return out;
}
export const PAUSE_FILES = [['dir_exec.STOP', 'scalp'], ['exec.STOP', 'gap'], ['vf4_live.STOP', 'vf-4'], ['volfarm_live.STOP', 'vf-3'], ['gaplive.STOP', 'gr-3']];
export const REAL_DIRS = Object.freeze({
  fcopp: process.env.FCOPP_DIR || path.join(HOME, '.perpdex-lab', 'fcopp'),
  venuecheck: process.env.FC_VENUECHECK_DIR || path.join(HOME, '.perpdex-lab', 'venue-check'),
  agents: path.join(HOME, 'Library', 'LaunchAgents'),
});
const r2 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100) / 100);
const iso = (t) => (t == null ? null : new Date(t).toISOString());
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const readL = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

// ── strategy trades (exec) ──────────────────────────────────
// Only mode live counts as real. dry entries are signed locally and never sent, so they stay out of this ledger.
export function strategyTrades(book, events) {
  const live = (p) => p?.mode === 'live';
  const leg = (l) => (l ? { venue: l.venue, sym: l.sym, size: l.size0 ?? l.size, px: l.px, src: l.src ?? null } : null);
  const pos = (p, state) => ({ id: p.id, key: p.key, coin: p.c, state, opened_at: iso(p.opened_at), closed_at: iso(p.closed_at),
    held_h: r2(((p.closed_at ?? Date.now()) - p.opened_at) / 3_600_000), reason: p.reason ?? null, realized_usd: r2(p.realized_usd),
    entry_net_bps: p.entry_net_bps, entry_gap_bps: p.entry_gap_bps, long: leg(p.long), short: leg(p.short), basis: p.basis ?? null });
  const open = (book?.open || []).filter(live).map((p) => pos(p, 'open'));
  const closed = (book?.closed || []).filter(live).map((p) => pos(p, 'closed')).reverse();
  const steps = events.filter((e) => e.kind === 'step' && e.mode === 'live').map((e) => ({ at: iso(e.at), entered: e.entered?.length ?? 0, closed: e.closed?.length ?? 0,
    unwound: e.unwound?.length ?? 0, errors: (e.errors || []).map((x) => x.error), rejected: (e.rejected || []).map((x) => `${x.key}: ${x.why}`) })).reverse().slice(0, 50);
  const modes = events.filter((e) => e.kind === 'mode' || e.kind === 'stop').map((e) => ({ at: iso(e.at), kind: e.kind, from: e.from ?? null, to: e.to ?? null, note: e.note ?? null })).reverse().slice(0, 20);
  const wins = closed.filter((p) => p.realized_usd > 0).length;
  return { open, closed, steps, modes,
    totals: { entries: open.length + closed.length, closed: closed.length, wins, win_pct: closed.length ? r2((100 * wins) / closed.length) : null,
      realized_usd: r2(closed.reduce((s, p) => s + (p.realized_usd || 0), 0)), median_held_h: med(closed.map((p) => p.held_h)) } };
}
const med = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b), n = s.length; return n ? r2(n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

// venuecheck stores raw either as an object or as its JSON text
export const rawOf = (c) => { const r = c?.raw; if (typeof r !== 'string') return r ?? null; try { return JSON.parse(r); } catch { return null; } };
// equity from a mainnet run's balance check (newer than the 3 h watch line right after a deposit)
export function runEquity(run) {
  const c = (run?.checks || []).find((x) => (x.id ?? x.check) === 'balance_positions' && x.status === 'PASS');
  const e = rawOf(c)?.balance?.equity;
  return e != null && Number.isFinite(Number(e)) ? { equity: r2(e), at: run.at } : null;
}

// ── venuecheck mainnet test orders ──────────────────────────
// Any object in a check's raw that carries a size and a price and an order id is one order the checker sent.
export function testOrders(run) {
  const out = [];
  const walk = (o, check, where) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach((x, i) => walk(x, check, where)); return; }
    const size = o.size ?? o.asked, px = o.px ?? o.limit_px ?? o.top_ask ?? o.top_bid;
    // open_after_* are reads of resting orders, not orders sent
    if (size != null && px != null && (o.cid != null || o.id != null || o.order != null) && !/^open_after/.test(where || '')) {
      out.push({ venue: run.venue, at: run.at, check, step: where || null, sym: o.sym ?? run.sym ?? null, size: String(size), px: String(px),
        filled: o.filled != null ? String(o.filled) : null, ok: o.ok ?? o.order?.ok ?? null, usd: r2(Number(size) * Number(px)) });
      return; // the nested order object is the same order
    }
    for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object' && k !== 'raw') walk(v, check, k);
  };
  for (const c of run.checks || []) walk(rawOf(c), c.id ?? c.check ?? c.name, null);
  return out;
}

// ── cadence from launchd plists ─────────────────────────────
const WD = ['일', '월', '화', '수', '목', '금', '토'];
export function cadenceOf(d, loopNote = {}) {
  if (d.KeepAlive) return loopNote[d.Label] ?? '상주 (멈추면 바로 다시 뜸)';
  if (d.StartInterval) return d.StartInterval % 3600 === 0 ? `${d.StartInterval / 3600}시간마다` : d.StartInterval % 60 === 0 ? `${d.StartInterval / 60}분마다` : `${d.StartInterval}초마다`;
  const cals = [].concat(d.StartCalendarInterval || []);
  if (!cals.length) return '수동';
  return cals.map((c) => {
    const mm = String(c.Minute ?? 0).padStart(2, '0');
    if (c.Weekday != null) return `매주 ${WD[c.Weekday % 7]} ${String(c.Hour ?? 0).padStart(2, '0')}:${mm}`;
    if (c.Hour != null) return `매일 ${String(c.Hour).padStart(2, '0')}:${mm}`;
    return `매시 :${mm}`;
  }).join(', ');
}
// what each tracker looks at; KeepAlive loops keep their own clock (from the job's code)
export const TRACKERS = Object.freeze({
  'com.perpdexlab.fcgap-rec': { ko: '실제 호가 가격차 기록 (Extended·Lighter 전 종목, 기준 + 빠른 익절 4변형)', loop: '10초마다 (상주)' },
  'com.perpdexlab.fcopp-scan': { ko: '기회 스캔·페이퍼 장부·실거래 exec 진입·청산 판단·동시 호가 저장', loop: '매시 :20 (상주 루프)' },
  'com.perpdexlab.fcpaper-forward': { ko: '펀딩 캐리 전진 페이퍼', loop: '매시 :12 (상주 루프)' },
  'com.perpdexlab.fcvenue-watch': { ko: '거래소 잔고·포지션 읽기 (주문 없음)' },
  'com.perpdexlab.fcjournal-sync': { ko: '통합 일지 동기화 (모든 장부 → journal.db)' },
  'com.perpdexlab.fcgrid-forward': { ko: '그리드 전진 페이퍼·관찰 줄' },
  'com.perpdexlab.fccomp-run': { ko: '트레이딩 대회 봇 (live 는 봇별 승인)' },
  'com.perpdexlab.fcopp-discover': { ko: '계속 찾기 (새 묶음 발견·검증)' },
  'com.perpdexlab.fcunlock-forward': { ko: '토큰 언락 헤지 전진 페이퍼' },
  'com.perpdexlab.fcvault': { ko: '유휴 자금 볼트 주차 기록' },
  'com.perpdexlab.fcjournal-weekly': { ko: '주간 제안 (승인 대기)' },
  'com.perpdexlab.fcresearch-breadth-paper': { ko: '교차 단면 유망 3가족 페이퍼' },
  'com.perpdexlab.fcresearch-refresh': { ko: '연구 주 1회 갱신' },
  'com.perpdexlab.fcresearch-terminal': { ko: '8749 화면 서버' },
});
let cadCache = null;
export function cadence(dir = REAL_DIRS.agents, now = Date.now()) {
  if (cadCache && now - cadCache.at < 300_000 && cadCache.dir === dir) return cadCache.rows;
  const rows = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^com\.perpdexlab\.fc.*\.plist$/.test(f)).sort(); } catch { /* none */ }
  for (const f of files) {
    let d;
    try { d = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(dir, f)], { encoding: 'utf8', timeout: 5000 })); } catch { continue; }
    const t = TRACKERS[d.Label] || {};
    rows.push({ job: d.Label.replace('com.perpdexlab.', ''), what: t.ko ?? null, every: d.KeepAlive && t.loop ? t.loop : cadenceOf(d) });
  }
  cadCache = { at: now, dir, rows };
  return rows;
}

// ── gaprec summary (real fill recorder) ─────────────────────
export function gaprecView(dir) {
  const st = readJ(path.join(dir, 'gaprec', 'state.json'));
  const tr = readL(path.join(dir, 'gaprec', 'trades.jsonl'));
  if (!st) return null;
  const by = new Map();
  for (const t of tr) { const k = t.v.includes(':') ? t.v.split(':')[1] : 'base'; (by.get(k) ?? by.set(k, []).get(k)).push(t.pnl_bps); }
  const variants = [...by].map(([k, p]) => ({ k, n: p.length, mean: r2(p.reduce((s, x) => s + x, 0) / p.length), median: med(p), win: r2((100 * p.filter((x) => x > 0).length) / p.length) }));
  return { at: st.at, started_at: st.started_at, counts: st.counts, open: Object.keys(st.open || {}).length,
    variants_open: Object.fromEntries(Object.entries(st.variants || {}).map(([k, v]) => [k, Object.keys(v.open || {}).length])), variants, speed: speedCheck(tr) };
}

// Is 10 s fast enough? (owner 2026-11-20 "10초단위면 괜찮은 요소 ... 더 빠르게 필요해질때 말하라")
// A take profit exit is decided on sample t (net >= tp) and filled on sample t+1, 10 s later. If the fill keeps landing below
// the tp it was decided at, the profit is gone inside those 10 s and a faster exit loop would pay. Raise it only with enough
// exits: n >= SPEED.min_n take profit exits and >= SPEED.miss_pct of them filled below tp (agent proposed thresholds, owner 2026-11-20).
export const SPEED = Object.freeze({ min_n: 20, miss_pct: 30 });
export function speedCheck(trades, rule = SPEED) {
  const tp = trades.filter((t) => t.reason === 'take_profit' && t.v?.includes(':') && VARIANTS[t.v.split(':')[1]]?.tp_bps != null);
  const miss = tp.filter((t) => t.pnl_bps < VARIANTS[t.v.split(':')[1]].tp_bps);
  const lost = tp.map((t) => VARIANTS[t.v.split(':')[1]].tp_bps - t.pnl_bps);
  const miss_pct = tp.length ? r2((100 * miss.length) / tp.length) : null;
  const need = tp.length >= rule.min_n && miss_pct >= rule.miss_pct;
  return { n: tp.length, miss: miss.length, miss_pct, median_lost_bps: med(lost), need_faster: need,
    note: !tp.length ? '익절 청산 아직 없음' : tp.length < rule.min_n ? `익절 청산 ${tp.length}건, ${rule.min_n}건부터 판정`
      : need ? `10초 사이 익절 목표 아래로 체결 ${miss_pct}%: 더 빠른 청산 판단이 필요 (운영자 에게 보고)` : `10초로 충분 (목표 아래 체결 ${miss_pct}%)` };
}

// ── the whole view ──────────────────────────────────────────
// HL has no 3 h watch line, so its balance only came from the mainnet check run (null). The hourly scan reads every exec
// venue's balance (health.json last_scan.exec.balances): it fills a missing balance and replaces an older one.
// owner 2026-11-27 "잔액이 ... 다다르네": a scan balance tagged src 'paper' (the scan's dry paper book, $100 per venue) is
// not money and never enters the real total. src: the equity_src label for the rows this call writes.
export function scanBalances(venues, scan, src = 'scan') {
  const out = { ...(venues || {}) };
  const at = scan?.at ?? null;
  for (const [v, b] of Object.entries(scan?.exec?.balances || {})) {
    if (!Number.isFinite(Number(b?.equity)) || b?.src === 'paper') continue;
    const cur = out[v];
    const newer = !cur || cur.equity == null || (at && (!cur.equity_at || Date.parse(at) > Date.parse(cur.equity_at)));
    if (newer) out[v] = { ...(cur || { functional_ok: false, nets: [] }), equity: Number(b.equity), equity_at: at, equity_src: src };
  }
  return out;
}
// the scalp engine's real venue reads (fcscalp writes balances_now.json every equity refresh), in the scan shape
export const engineScan = (file) => { const j = readJ(file); return j?.venues ? { at: j.at, exec: { balances: j.venues } } : null; };

// owner 2026-11-27 "거래소 잔고 옆에 거래량도": traded notional per venue from the live fill ledger (dir_trades.jsonl, every
// real open and close of the direction / scalp engines). An open counts its usd, a close size x exit price. today = the
// KST day, d7 = the last 7 x 24 h, all = the whole ledger. n = fills (opens + closes).
export function venueVolume(rows = [], now = Date.now()) {
  const day0 = Math.floor((now + 9 * 3600e3) / 86400e3) * 86400e3 - 9 * 3600e3, w7 = now - 7 * 86400e3;
  const by = {}, total = { today_usd: 0, d7_usd: 0, all_usd: 0, n_today: 0, n_7d: 0, n_all: 0 };
  for (const r of rows) {
    if (!r || r.mode !== 'live' || !r.venue || (r.kind !== 'open' && r.kind !== 'close')) continue;
    const u = r.kind === 'open' && Number(r.usd) > 0 ? Number(r.usd) : Math.abs(Number(r.size) * Number(r.px));
    if (!(u > 0)) continue;
    const b = by[r.venue] ||= { today_usd: 0, d7_usd: 0, all_usd: 0, n_today: 0, n_7d: 0, n_all: 0 };
    for (const x of [b, total]) {
      x.all_usd += u; x.n_all++;
      if (r.at >= w7) { x.d7_usd += u; x.n_7d++; }
      if (r.at >= day0) { x.today_usd += u; x.n_today++; }
    }
  }
  for (const x of [...Object.values(by), total]) for (const k of ['today_usd', 'd7_usd', 'all_usd']) x[k] = Math.round(x[k] * 100) / 100;
  return { by, total };
}

export function realLedger({ dirs = REAL_DIRS, now = Date.now() } = {}) {
  const F = (...p) => path.join(dirs.fcopp, ...p);
  const m = readJ(F('exec.json'), {}) || {};
  const stop = fs.existsSync(F('exec.STOP'));
  const approved = typeof m.approved_by_owner === 'string' && m.approved_by_owner.trim().length > 0 && Number.isFinite(Date.parse(m.approved_at ?? ''));
  const effective = stop ? 'off' : m.mode === 'live' ? (approved ? 'live' : 'off') : m.mode === 'dry' ? 'dry' : 'off';
  const events = readL(F('exec.jsonl'));
  const strat = strategyTrades(readJ(F('exec_book.json')), events);
  const fn = readJ(path.join(dirs.venuecheck, 'functional.json'));
  const venues = {}, tests = [];
  let vdirs = [];
  try { vdirs = fs.readdirSync(dirs.venuecheck, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { /* none */ }
  for (const v of vdirs) {
    const w = readL(path.join(dirs.venuecheck, v, 'watch.jsonl')).at(-1) ?? null;
    let runs = [];
    try { runs = fs.readdirSync(path.join(dirs.venuecheck, v)).filter((f) => f.endsWith('.mainnet.json')).sort(); } catch { /* none */ }
    let re = null;
    for (const f of runs) { const r = readJ(path.join(dirs.venuecheck, v, f)); if (!r) continue; tests.push(...testOrders({ ...r, venue: r.venue ?? v })); re = runEquity(r) ?? re; }
    const fv = fn?.venues?.[v];
    if (!w && !fv && !runs.length) continue;
    // newest balance wins: the watch line (every 3 h) or the last mainnet check run
    const useRun = re && (!w || w.equity == null || w.status !== 'pass' || Date.parse(re.at) > Date.parse(w.at));
    venues[v] = { equity: useRun ? re.equity : (w?.equity ?? null), equity_at: useRun ? re.at : (w?.at ?? null), equity_src: useRun ? 'mainnet_check' : w ? 'watch' : null,
      positions: w?.positions ?? null, watched_at: w?.at ?? null, watch_status: w?.status ?? null,
      functional_ok: fv?.functional_ok ?? false, checked_at: fv?.at ?? null, pass: fv?.pass ?? null, total: fv?.total ?? null, nets: fv?.nets ?? [] };
  }
  Object.assign(venues, scanBalances(venues, readJ(F('health.json'))?.last_scan));
  Object.assign(venues, scanBalances(venues, engineScan(F('balances_now.json')), 'engine'));
  const volume = venueVolume(readL(F('dir_trades.jsonl')), now);
  for (const [v, x] of Object.entries(volume.by)) if (venues[v]) venues[v].vol = x;
  tests.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const blockers = [];
  if (stop) blockers.push('exec.STOP 파일 있음 (실거래 강제 정지)');
  if (effective !== 'live') blockers.push(`exec 모드 ${effective} (live 아님)`);
  if (!approved) blockers.push('운영자 서면 승인 없음 (approved_by_owner)');
  blockers.push('검증 통과(PASS_RULE) 전략 없음이면 진입 0: 진입마다 그 쌍의 판정을 다시 잰다');
  return {
    at: iso(now), version: 'fcreal-1',
    // every live runner's STOP file (owner 12-07: the header said only "dry" while all real trading was paused)
    exec: { mode: effective, set_mode: m.mode ?? 'off', stopped: stop, paused: PAUSE_FILES.filter(([f]) => fs.existsSync(F(f))).map(([, k]) => k), approved, approved_at: m.approved_at ?? null, armed_at: m.armed_at ?? null, blockers,
      exit_check: '청산 판단은 기회 스캔(매시 :20) 때만. 실거래를 켤 때 10초 호가 청산 판단을 붙인다 (owner 2026-11-20 초반은 10초로 충분, 더 빨라야 하면 아래 속도 판정이 알림)' },
    strategy: strat, tests, venues, volume: volume.total,
    // fc-plan stage 1 item 4: a venue whose balance is unknown is listed, not summed as 0
    equity_usd: r2(Object.values(venues).reduce((s, v) => s + (Number.isFinite(Number(v.equity)) && v.equity != null ? Number(v.equity) : 0), 0)),
    equity_unknown: Object.entries(venues).filter(([, v]) => v.equity == null || !Number.isFinite(Number(v.equity))).map(([k]) => k),
    gaprec: gaprecView(dirs.fcopp), cadence: cadence(dirs.agents, now),
  };
}
