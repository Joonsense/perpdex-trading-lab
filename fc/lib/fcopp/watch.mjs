// Watch: the opportunity engine and its feeders must never fail silently. Each scan loop iteration (and the daily
// discover run, as the reverse check on the loop) evaluates a fixed list of checks and sends Telegram only when a
// check turns bad or comes back (alert on bad news, one recovery line, no repeats). State in FCOPP_DIR/watch.json.
// evaluate() and transitions() are pure; gather() does the file and disk reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOUR } from './config.mjs';
import { fp, readJ, readL, writeJ } from './store.mjs';

export const WATCH = {
  version: 'watch-1',
  scan_age_h: 2.5,       // the hourly scan has not finished for this long
  data_lag_h: 3,         // the newest venue hour the scan saw is this old (collector stalled)
  scan_fail_n: 2,        // consecutive failed scan iterations
  bad_source_n: 3,       // the same source bad in this many consecutive scans
  discover_age_h: 30,    // daily discover (05:40) missed a day
  forward_age_h: 2.5,    // fcpaper forward loop (hourly :12) status file
  micro_age_h: 3,        // farm 1s micro forward recorder
  disk_free_gb: 10,
  mctl_age_h: 0.25,      // manual control recorder (launchd every 60 s) book not updated
  mctl_stuck_h: 11,      // an open control record outlives its last checkpoint (+4h) and give up (+6h) by 1 h
  // directional and scalp jobs (2026-11-21, owner "시스템이 모두 다 잘돌아가는지 계속해서 트랙킹")
  scalp_age_m: 5,        // fcscalp writes state.json every minute
  scalp_ws_s: 120,       // its HL stream's last message, as of that write
  scalp_rss_mb: 600,     // the collector keeps bounded history (bars_in_memory); far above the ~80MB it runs at
  dirwatch_age_m: 5,     // fcdirwatch writes dir2/live.json every 2 s
  dir_age_h: 2.5,        // fcdir hourly run writes dir2/state.json at :00
};

export const LABEL = {
  scan_age: '시간당 스캔 멈춤',
  scan_fail: '스캔 연속 실패',
  data_lag: '시장 데이터 지연 (수집기 확인)',
  bad_source: '원천 데이터 계속 나쁨',
  discover_age: '매일 기회 탐색 안 돎',
  forward_age: '펀딩 캐리 forward 루프 멈춤',
  forward_fail: '펀딩 캐리 forward 연속 실패',
  micro_age: '1초 미시 전진 기록 멈춤',
  disk: '디스크 여유 부족',
  ledger: '장부 파일 손상',
  mctl_age: '수동 신호 대조군 기록 멈춤',
  mctl_stuck: '수동 신호 대조군 기록 안 닫힘',
  scalp_age: '단타 수집기 멈춤',
  scalp_ws: '단타 수집기 HL 연결 끊김',
  scalp_rss: '단타 수집기 메모리 과다',
  dirwatch_age: '방향 청산 1초 감시 멈춤',
  dir_age: '방향 매매 매시 실행 멈춤',
};

const hAgo = (now, t) => (t == null || !Number.isFinite(t) ? null : Math.round(((now - t) / HOUR) * 10) / 10);
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return null; } };

export function gather(now = Date.now(), env = process.env) {
  const health = readJ(fp('health.json'));
  const scans = readL(fp('scans.jsonl'), 6);
  const disc = readJ(fp('discover.json'));
  const fwdFile = env.FCPAPER_STATUS_FILE || path.join(os.homedir(), '.perpdex-lab', 'fcpaper', 'forward', 'status.json');
  const microFile = env.FARM_MFWD_FILE || path.join(os.homedir(), 'swan-farm', 'var', 'farm', 'microfwd.json');
  const micro = readJ(microFile);
  const mctl = readJ(fp('manual_control.json'));
  const fwdLoop = readJ(path.join(path.dirname(fwdFile), 'loop.json'));
  const scalp = readJ(fp('scalp', 'state.json'));
  const dir2 = readJ(fp('dir2', 'state.json'));
  let diskGb = null;
  try { const s = fs.statfsSync(fp('.')); diskGb = Math.round((s.bavail * s.bsize) / 1e9); } catch { /* unknown */ }
  return {
    now,
    scan_at: health?.last_scan?.at ? Date.parse(health.last_scan.at) : null,
    scan_T: health?.last_scan?.T ? Date.parse(health.last_scan.T) : null,
    bad_sources: scans.map((s) => s.sources_bad || []),
    discover_at: disc?.ran_at ? Date.parse(disc.ran_at) : null,
    forward_at: mtime(fwdFile),
    forward_fail: fwdLoop && Number.isFinite(fwdLoop.fail_streak) ? { n: fwdLoop.fail_streak, err: fwdLoop.last_error || null } : null,
    micro_at: micro?.ts ? micro.ts * 1000 : mtime(microFile),
    disk_free_gb: diskGb,
    mctl_at: Number.isFinite(mctl?.updated_at) ? mctl.updated_at : null,
    mctl_open: mctl ? (mctl.records || []).filter((r) => r.status === 'open').map((r) => r.signal_at) : null,
    scalp: scalp ? { at: Number(scalp.at) || null, ws_up: !!scalp.ws_up, ws_last_ms: scalp.ws_last_ms ?? null, rss_mb: scalp.rss_mb ?? null } : null,
    dirwatch_at: mtime(fp('dir2', 'live.json')),
    dir_at: Number(dir2?.at) || mtime(fp('dir2', 'state.json')),
  };
}

// loop: { fail_streak, last_error } from the scan loop; ledger: issues queued by readLedger this process.
export function evaluate(g, { loop = null, ledger = [] } = {}, R = WATCH) {
  const out = [];
  const add = (key, bad, detail) => out.push({ key, ok: !bad, detail });
  const sa = hAgo(g.now, g.scan_at);
  if (g.scan_at != null || g.scan_T != null) add('scan_age', sa == null || sa > R.scan_age_h, `마지막 스캔 ${sa ?? '?'}시간 전`);
  if (loop) add('scan_fail', (loop.fail_streak || 0) >= R.scan_fail_n, `연속 ${loop.fail_streak || 0}번${loop.last_error ? `: ${String(loop.last_error).slice(0, 120)}` : ''}`);
  const lag = hAgo(g.now, g.scan_T);
  if (g.scan_T != null) add('data_lag', lag > R.data_lag_h, `최신 시장 시각 ${lag}시간 전`);
  const recent = g.bad_sources.slice(-R.bad_source_n);
  const always = recent.length >= R.bad_source_n ? recent.reduce((a, b) => a.filter((x) => b.includes(x))) : [];
  add('bad_source', always.length > 0, always.length ? always.join(', ') : '없음');
  const da = hAgo(g.now, g.discover_at);
  if (g.discover_at != null) add('discover_age', da > R.discover_age_h, `마지막 탐색 ${da}시간 전`);
  const fa = hAgo(g.now, g.forward_at);
  if (g.forward_at != null) add('forward_age', fa > R.forward_age_h, `status.json ${fa}시간 전`);
  if (g.forward_fail) add('forward_fail', g.forward_fail.n >= R.scan_fail_n, `연속 ${g.forward_fail.n}번${g.forward_fail.err ? `: ${String(g.forward_fail.err).slice(0, 120)}` : ''}`);
  const ma = hAgo(g.now, g.micro_at);
  if (g.micro_at != null) add('micro_age', ma > R.micro_age_h, `microfwd ${ma}시간 전`);
  const ca = hAgo(g.now, g.mctl_at);
  if (g.mctl_at != null) add('mctl_age', ca > R.mctl_age_h, `manual_control.json ${ca}시간 전`);
  if (g.mctl_open) {
    const old = g.mctl_open.filter((t) => hAgo(g.now, t) > R.mctl_stuck_h);
    add('mctl_stuck', old.length > 0, old.length ? `열린 기록 ${old.length}건이 ${R.mctl_stuck_h}시간 넘음` : `열린 기록 ${g.mctl_open.length}건 정상`);
  }
  if (g.scalp) {
    const m = g.scalp.at == null ? null : Math.round((g.now - g.scalp.at) / 6e3) / 10;
    add('scalp_age', m == null || m > R.scalp_age_m, `state.json ${m ?? '?'}분 전`);
    const ws = g.scalp.ws_last_ms == null ? null : Math.round(g.scalp.ws_last_ms / 1000);
    add('scalp_ws', !g.scalp.ws_up || ws == null || ws > R.scalp_ws_s, g.scalp.ws_up ? `마지막 수신 ${ws ?? '?'}초 전` : '연결 안 됨');
    if (g.scalp.rss_mb != null) add('scalp_rss', g.scalp.rss_mb > R.scalp_rss_mb, `${g.scalp.rss_mb}MB`);
  }
  if (g.dirwatch_at != null) { const m = Math.round((g.now - g.dirwatch_at) / 6e3) / 10; add('dirwatch_age', m > R.dirwatch_age_m, `live.json ${m}분 전`); }
  if (g.dir_at != null) { const h = hAgo(g.now, g.dir_at); add('dir_age', h > R.dir_age_h, `state.json ${h}시간 전`); }
  if (g.disk_free_gb != null) add('disk', g.disk_free_gb < R.disk_free_gb, `남은 ${g.disk_free_gb}GB`);
  add('ledger', ledger.length > 0, ledger.length ? ledger.map((x) => `${x.file} → ${x.restored_from ? `${x.restored_from} 백업 복원` : '백업 없음, 중단'} (원본 ${x.kept})`).join('; ') : '정상');
  return out;
}

// Messages only on a change of state. The ledger check is an event, not a level: it alerts each time it fires.
export function transitions(prev, checks, now = Date.now()) {
  const state = { ...(prev?.checks || {}) };
  const msgs = [];
  for (const c of checks) {
    const was = state[c.key];
    if (!c.ok && (!was || was.ok || c.key === 'ledger')) msgs.push(`경보 ${LABEL[c.key] || c.key}: ${c.detail}`);
    if (c.ok && was && !was.ok && c.key !== 'ledger') msgs.push(`회복 ${LABEL[c.key] || c.key}: ${c.detail}`);
    state[c.key] = { ok: c.ok, detail: c.detail, since: was && was.ok === c.ok ? was.since : now };
  }
  return { state: { version: WATCH.version, at: new Date(now).toISOString(), checks: state }, msgs };
}

export async function watchOnce({ loop = null, ledger = [], send = async () => {}, now = Date.now() } = {}) {
  const prev = readJ(fp('watch.json'));
  const checks = evaluate(gather(now), { loop: loop ?? prev?.loop ?? null, ledger });
  const { state, msgs } = transitions(prev, checks, now);
  state.loop = loop ?? prev?.loop ?? null;
  writeJ(fp('watch.json'), state);
  for (const m of msgs) await send(m);
  return { checks, msgs };
}

// one line of the daily brief from watch.json: all checks fine, or which are bad
export function watchLine(w) {
  const cs = Object.entries(w?.checks || {});
  if (!cs.length) return null;
  const bad = cs.filter(([, c]) => !c.ok);
  return bad.length ? `점검 이상 ${bad.length}/${cs.length}: ${bad.map(([k, c]) => `${LABEL[k] || k} (${c.detail})`).join(', ')}` : `시스템 점검 ${cs.length}개 모두 정상`;
}
