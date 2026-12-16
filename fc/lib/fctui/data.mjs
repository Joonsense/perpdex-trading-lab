// Data for fctui. Read only: GETs against the 8749 terminal (already running under launchd), a few small files and
// `launchctl list`. Nothing here writes, places orders or touches keys. When 8749 is down the watch, jobs and carry
// still show from files so the view says what is broken instead of going blank.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { load as loadPositions } from '../fcpos/positions.mjs';
import { readJournal } from '../fcjournal/db.mjs';
import { readVenueChecks } from '../venuecheck/state.mjs';
import { realLedger, REAL_DIRS, pausedRunners, liveArmed } from '../fcreal/real.mjs';
import { realTradesView, loadContext } from '../fcreal/fills.mjs';
import { loadTodo } from '../fcopp/todo.mjs';
import { JOURNAL_DB } from '../fcjournal/db.mjs';
import { loadChance } from '../fcopp/chance.mjs';
import { SIDE_GATE } from '../fcopp/dirgate.mjs';
import { DIR_EXEC, readDirMode, effectiveMode, bookFile, readLedger, ledgerStats } from '../fcopp/direxec.mjs';

export const API = process.env.FCTUI_API || 'http://127.0.0.1:8749';
const FCOPP = process.env.FCOPP_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcopp');
const RUNS = process.env.FCRESEARCH_RUNS || path.join(os.homedir(), '.perpdex-lab', 'fcresearch', 'runs');
const FCGRID = process.env.FCGRID_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcgrid');
const FCPAPER = process.env.FCPAPER_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcpaper');

// resident = should always have a pid; scheduled = runs and exits, judged by last exit code
export const JOBS = [
  { label: 'com.perpdexlab.fcopp-scan', what: '기회 스캔 매시 :20', resident: true },
  { label: 'com.perpdexlab.fcresearch-terminal', what: '8749 화면·API', resident: true },
  { label: 'com.perpdexlab.fcpaper-forward', what: '펀딩 캐리 forward :12', resident: true },
  { label: 'com.perpdexlab.swan-farm-app', what: '8077 페이퍼 엔진', resident: true },
  { label: 'com.perpdexlab.swan-farm-lab', what: '연구소 변이 매시', resident: true },
  { label: 'com.perpdexlab.fcdirwatch', what: '방향 청산 1초·진입 60s', resident: true },
  { label: 'com.perpdexlab.fcscalp', what: '단타 10초봉 수집·페이퍼 64칸', resident: true },
  { label: 'com.perpdexlab.fcdir', what: '방향 실거래 dir2 매시 :00', resident: false },
  { label: 'com.perpdexlab.fcopp-discover', what: '계속 찾기 매일 05:40', resident: false },
  { label: 'com.perpdexlab.fcresearch-refresh', what: '연구 갱신 주 1회', resident: false },
  { label: 'com.perpdexlab.fcresearch-breadth-paper', what: '전 종목 유망 3 페이퍼', resident: false },
  { label: 'com.perpdexlab.swan-farm-micro', what: '미시구조 매일 05:10', resident: false },
  { label: 'com.perpdexlab.fcarb', what: '교차 거래소 차익 페이퍼', resident: true },
  { label: 'com.perpdexlab.fcgap-rec', what: '가격차 기록기', resident: true },
  { label: 'com.perpdexlab.fcpulse', what: '시장 맥박 감시', resident: true },
  { label: 'com.perpdexlab.fccomp-run', what: '복리 실행 1분', resident: false },
  { label: 'com.perpdexlab.fcopp-manual-control', what: '수동 제어 1분', resident: false },
  { label: 'com.perpdexlab.fcjournal-real', what: '실거래 일지 10분', resident: false },
  { label: 'com.perpdexlab.fcjournal-sync', what: '일지 동기화 매시 :35', resident: false },
  { label: 'com.perpdexlab.fcjournal-weekly', what: '주간 일지 일 09:00', resident: false },
  { label: 'com.perpdexlab.fcopp-autobook', what: '자동 장부 매시 :50', resident: false },
  { label: 'com.perpdexlab.fcbigmove', what: '큰 움직임 30분', resident: false },
  { label: 'com.perpdexlab.fcnews', what: '뉴스 30분', resident: false },
  { label: 'com.perpdexlab.fcpoints', what: '포인트 매시', resident: false },
  { label: 'com.perpdexlab.fcvenue-watch', what: '거래소 잔고 감시 매시', resident: false },
  { label: 'com.perpdexlab.fcgrid-forward', what: '그리드 전진 4시간 :25', resident: false },
  { label: 'com.perpdexlab.fcunlock-forward', what: '언락 전진 매일 09:05', resident: false },
  { label: 'com.perpdexlab.fcvault', what: '볼트 매일 06:10', resident: false },
];
// Labels launchd has under these prefixes but JOBS does not name still show (as "목록에 없음"), so a new job is never silent.
export const JOB_PREFIX = /^com\.perpdexlab\.(fc|swan-farm)/;

const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

async function get(p, ms) {
  const r = await fetch(API + p, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${p} ${r.status}`);
  return r.json();
}

export function parseLaunchctl(text, jobs = JOBS) {
  const seen = new Map();
  for (const line of text.split('\n')) {
    const m = line.trim().split(/\s+/);
    if (m.length >= 3) seen.set(m[2], { pid: m[0] === '-' ? null : Number(m[0]), exit: m[1] === '-' ? null : Number(m[1]) });
  }
  const known = new Set(jobs.map((j) => j.label));
  const extra = jobs === JOBS ? [...seen.keys()].filter((l) => JOB_PREFIX.test(l) && !known.has(l)).sort()
    .map((label) => ({ label, what: '목록에 없음 (data.mjs JOBS 에 추가)', resident: seen.get(label).pid != null })) : [];
  return [...jobs, ...extra].map((j) => {
    const s = seen.get(j.label);
    if (!s) return { ...j, loaded: false, pid: null, exit: null };
    // a resident job killed by our own kickstart shows -15 while running again: the pid decides, not the code
    return { ...j, loaded: true, pid: s.pid, exit: s.pid ? null : s.exit };
  });
}

const jobs = () => new Promise((res) => execFile('launchctl', ['list'], { timeout: 5000 }, (e, out) => res(e ? null : parseLaunchctl(out))));

function watchFromFile() {
  const w = readJ(path.join(FCOPP, 'watch.json'));
  if (!w) return null;
  return { at: w.at, loop: w.loop || null, checks: Object.entries(w.checks || {}).map(([key, c]) => ({ key, label: key, ok: c.ok, detail: c.detail, since: c.since ? new Date(c.since).toISOString() : null })) };
}

function carry() {
  const dir = path.join(FCPAPER, 'forward');
  const sum = readJ(path.join(dir, 'summary.json'));
  return { status: readJ(path.join(dir, 'status.json')), loop: readJ(path.join(dir, 'loop.json')), metrics: sum?.metrics || null };
}

// placement plan written by `run.mjs place` (after discover 05:40): budget ladder and the venue split
function plan() {
  const p = readJ(path.join(FCOPP, 'placement_plan.json'));
  if (!p) return null;
  return { at: p.at, budget_usd: p.budget_usd, trade_usd: p.trade_usd, hub: p.hub, idle_usd: p.idle_usd, excess_usd_day: p.excess_usd_day,
    venues: (p.venues || []).map((v) => ({ venue: v.venue, target_usd: v.target_usd, chain: v.chain, asset: v.asset })), ladder: p.sizing?.ladder || [] };
}

// live gap book (Paradex, Variational) and the manual signals it records (paper_live.json, manual.json from the scan)
export function liveGap() {
  const b = readJ(path.join(FCOPP, 'paper_live.json')), m = readJ(path.join(FCOPP, 'manual.json'));
  if (!b && !m) return null;
  const by = {};
  for (const t of b?.trades || []) {
    const pair = String(t.key).split(':')[1] || '?';
    const g = (by[pair] ||= { pair, n: 0, sum: 0, wins: 0 });
    g.n++; g.sum += t.pnl_bps ?? 0; if ((t.pnl_bps ?? 0) > 0) g.wins++;
  }
  const pairs = Object.values(by).map((g) => ({ pair: g.pair, n: g.n, mean_bps: g.sum / g.n, win: g.wins / g.n })).sort((a, c) => c.n - a.n);
  return { at: b?.live?.at ?? null, version: b?.version ?? null, venues: b?.live?.venues || {}, dropped: b?.live?.dropped || [], open: (b?.open || []).length, pending: (b?.pending || []).length,
    closed: (b?.trades || []).length, pairs, manual: m ? { at: m.at, gate: m.rule?.alert || null, signals: m.signals || [] } : null };
}

// pre-validation verdicts (runs/prevalid-*/summary.json), newest first. Written by the research scripts, read only here.
export function checks(dir = RUNS) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith('prevalid-')).sort().reverse(); } catch { return []; }
  return names.map((n) => readJ(path.join(dir, n, 'summary.json'))).filter(Boolean);
}

// F observation line on the fcgrid forward ledger (obs_prem.json, written hourly by the fcgrid forward job). Read only.
export function obsPrem(dir = FCGRID) {
  const S = readJ(path.join(dir, 'obs_prem.json'));
  if (!S?.summary) return null;
  return { ...S.summary, coins: S.coins || {}, recent: S.recent || [] };
}

// directional live path: mode, book, ledger, last steps (files) + the dir2 runner's state (dir2/state.json: cells with their
// promotion state, the signals handed to the executor, the universe). Files only, no HL and no lab.db.
export async function dirState(prev = null, { now = Date.now() } = {}) {
  const m = readDirMode(), eff = effectiveMode(m);
  const book = readJ(bookFile(eff.mode)) || { open: {}, days: {} };
  const rows = readLedger(eff.mode);
  let steps = [];
  try { steps = fs.readFileSync(path.join(FCOPP, 'dir_exec.jsonl'), 'utf8').trim().split('\n').slice(-5).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
  const st2 = readJ(path.join(FCOPP, 'dir2', 'state.json'));
  const cells = st2?.cells || [];
  const on = (x) => cells.some((c) => c.side === x && c.live);
  const fam = st2 ? { family: 'dir2', tf: '1h', coins: st2.universe || [], signals: st2.signals || {}, sides: { 1: { on: on(1) }, '-1': { on: on(-1) } }, on: on(1) || on(-1) } : null;
  const famErr = st2 ? null : 'dir2/state.json 없음 (scripts/fcdir2/run.mjs 가 매시 씀)';
  const famAt = st2?.at || 0;
  return { mode: m, eff, book, stats: ledgerStats(rows), last: rows.slice(-5), steps, fam, famAt, famErr, cells, maxOpen: st2?.max_open ?? null, lim: DIR_EXEC, sideGate: SIDE_GATE,
    crash: st2?.crash || null, coolUntil: Number(readJ(path.join(FCOPP, 'dir2', 'crash_cool.json'))?.until) || 0,
    live: readJ(path.join(FCOPP, 'dir2', 'live.json')),   // dirwatch 2 s snapshot: positions on the streamed mid, flow, BTC
    scalp: readJ(path.join(FCOPP, 'scalp', 'state.json')) };   // fcscalp minute state: collector health, 64 cells' forward verdicts
}

// slow = also refresh the board (it rebuilds from the 8077 lab, about 2 s)
// board: false skips the board call (first paint without waiting for the slow board)
export async function refresh(d, { slow = false, board = true, rpage = 1 } = {}) {
  d.err = {};
  const jobs_ = jobs();
  const fast = await Promise.allSettled([get('/api/opps/health', 5000), get('/api/opps/desk', 5000), get('/api/opps/points', 5000)]);
  const [h, dk, pt] = fast;
  if (h.status === 'fulfilled') d.health = h.value; else { d.err.api = h.reason?.message || 'down'; d.health = { ...(d.health || {}), watch: watchFromFile() }; }
  if (dk.status === 'fulfilled') d.desk = dk.value;
  if (pt.status === 'fulfilled') d.points = pt.value;
  if (board && (slow || !d.board) && !d.err.api) {
    try { d.board = await get('/api/opps/board', 20000); d.boardAt = Date.now(); } catch (e) { d.err.board = e.message; }
  }
  try { d.paused = pausedRunners(FCOPP); } catch (e) { d.err.paused = e.message; d.paused = null; }
  try { d.armed = liveArmed(FCOPP); } catch { d.armed = null; }
  d.carry = carry();
  d.plan = plan();
  d.live = liveGap();
  d.checks = checks();
  d.obs = obsPrem();
  try { d.pos = loadPositions(); } catch (e) { d.err.pos = e.message; d.pos = null; }
  try { d.journal = await readJournal(); } catch (e) { d.err.journal = e.message; d.journal = null; }
  try { d.real = realLedger(); } catch (e) { d.err.real = e.message; d.real = null; }
  try { const f = path.join(FCOPP, 'scalp', 'reallearn.json'); d.reallearn = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; } catch (e) { d.err.reallearn = e.message; d.reallearn = null; }
  try { d.todo = loadTodo(); } catch (e) { d.err.todo = e.message; d.todo = null; }
  try { d.trips = await realTradesView(JOURNAL_DB, loadContext(REAL_DIRS.fcopp, REAL_DIRS.venuecheck), { page: rpage, per: 15 }, { fcoppDir: REAL_DIRS.fcopp }); } catch (e) { d.err.trips = e.message; d.trips = null; }
  try { d.chance = loadChance(FCOPP); d.chanceM = loadChance(FCOPP, Date.now(), 'manual'); } catch (e) { d.err.chance = e.message; d.chance = null; d.chanceM = null; }
  try { d.dir = await dirState(d.dir, { slow }); } catch (e) { d.err.dir = e.message; d.dir = null; }
  try { d.venues = readVenueChecks(); } catch (e) { d.err.venues = e.message; d.venues = null; }
  try { const f = path.join(FCOPP, 'journal', 'proposals.json'); if (d.journal && fs.existsSync(f)) d.journal.proposals = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { d.err.proposals = e.message; }
  d.jobs = (await jobs_) || d.jobs || [];
  d.now = Date.now();
  return d;
}
