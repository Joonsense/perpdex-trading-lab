// Venue functional check state (owner 2026-11-20): per venue result files ~/.perpdex-lab/venue-check/<venue>/<date>.json written by
// scripts/venuecheck.mjs, and functional.json, the one file exec reads (lib/fcopp/exec.mjs functionalOk). Pure readers, no network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VENUECHECK_DIR = process.env.FC_VENUECHECK_DIR || path.join(os.homedir(), '.perpdex-lab', 'venue-check');
// order from the spec: HL, Lighter, Extended, Bybit, Pacifica, then Paradex (keys given), Binance (adapter 2026-11-20) and Variational (no testnet)
export const VENUES = ['hyperliquid', 'lighter', 'extended', 'bybit', 'pacifica', 'paradex', 'binance', 'ondo', 'variational'];
export const CHECKS = ['auth', 'balance_positions', 'specs', 'size_guard', 'market_roundtrip', 'post_only', 'trigger', 'partial_fill', 'leverage', 'resilience', 'kill_switch'];

// Optional checks (owner 2026-11-20 "부분 체결은 필수 아님"): BLOCKED does not hold functional_ok back, FAIL still does.
// partial_fill needs a top of book under half the $30 order cap; Extended has none (11-20 scan: 0 of 166 books), and at
// $30 trade sizes a partial fill on these books does not happen in practice.
export const OPTIONAL_CHECKS = Object.freeze(['partial_fill']);

// functional_ok when every required check is PASS and each optional one is PASS or BLOCKED on the latest run;
// anything else (FAIL, missing, no_keys, no_testnet) stays off
export function functionalFrom(results, at = new Date().toISOString()) {
  const venues = {};
  for (const r of results) {
    const sts = (r.checks || []).map((c) => c.status);
    const pass = sts.filter((s) => s === 'PASS').length;
    const by = Object.fromEntries((r.checks || []).map((c) => [c.id ?? c.check ?? c.name, c.status]));
    const named = CHECKS.every((c) => c in by);
    const ok = sts.length === CHECKS.length && (named
      ? CHECKS.every((c) => by[c] === 'PASS' || (OPTIONAL_CHECKS.includes(c) && by[c] === 'BLOCKED'))
      : r.status === 'pass' && pass === CHECKS.length);
    const nets = [...new Set((r.checks || []).map((c) => c.net ?? 'testnet'))];
    venues[r.venue] = { functional_ok: ok, status: r.status, pass, total: CHECKS.length, at: r.at ?? at, sym: r.sym ?? null, note: r.note ?? null, nets };
  }
  const testnet_only = Object.values(venues).every((v) => v.nets.every((n) => n === 'testnet'));
  return { version: 'venuecheck-1', at, testnet_only, venues };
}

export function latestResult(venue, dir = VENUECHECK_DIR) {
  const d = path.join(dir, venue);
  let files = [];
  try { files = fs.readdirSync(d).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch { return null; }
  if (!files.length) return null;
  try { return { file: path.join(d, files.at(-1)), ...JSON.parse(fs.readFileSync(path.join(d, files.at(-1)), 'utf8')) }; } catch { return null; }
}

// for the TUI: one row per venue in spec order, plus whatever else has a result folder
export function readVenueChecks(dir = VENUECHECK_DIR) {
  let fn = null;
  try { fn = JSON.parse(fs.readFileSync(path.join(dir, 'functional.json'), 'utf8')); } catch {}
  let extra = [];
  try { extra = fs.readdirSync(dir).filter((v) => !VENUES.includes(v) && fs.statSync(path.join(dir, v)).isDirectory()); } catch {}
  const rows = [...VENUES, ...extra.sort()].map((venue) => {
    const r = latestResult(venue, dir);
    const checks = Object.fromEntries((r?.checks || []).map((c) => [c.id, c.status]));
    return { venue, status: r?.status ?? fn?.venues?.[venue]?.status ?? 'not_run', functional_ok: fn?.venues?.[venue]?.functional_ok === true,
      pass: (r?.checks || []).filter((c) => c.status === 'PASS').length, total: CHECKS.length, at: r?.at ?? null, sym: r?.sym ?? null, note: r?.note ?? null,
      checks, spec_diff: r?.spec_diff || [], blocked: (r?.checks || []).filter((c) => c.status !== 'PASS').map((c) => ({ id: c.id, status: c.status, note: c.note })) };
  });
  return { dir, at: fn?.at ?? null, rows };
}

// Mainnet completion (owner 2026-11-20 "더이상안되면 그냥 그것은 실제 메인넷에서 각각 모두 다 진행"): checks that testnet
// could not pass (empty books, $0 test funds, top of book too thick for partial_fill) are rerun on mainnet with real, capped
// orders. pendingChecks = what is left for mainnet; mergeMainnet folds a mainnet run into the testnet record: a non PASS
// testnet check is replaced by the mainnet result of the same check (tagged net:'mainnet'), PASS testnet checks stay, the
// whole mainnet run is kept under rec.mainnet, and status / functional_ok are recomputed from the merged list.
export function pendingChecks(rec) {
  if (!rec?.checks?.length) return [...CHECKS];
  const by = new Map(rec.checks.map((c) => [c.id, c]));
  return CHECKS.filter((id) => by.get(id)?.status !== 'PASS');
}

// owner 2026-11-20 "메인넷 테스트하기전 테스트넷으로 다 검증": mainnet mode only for a venue whose testnet run actually ran
// the checklist (a record with checks, not no_keys / no_testnet / a crash). Returns null when allowed, else the reason.
// owner 2026-11-20 "1,2,3 번 다 안되는듯 그냥 이것들은 메인넷으로": no usable testnet for these, mainnet checks go straight
// (same $30 cap, flat start guard, 1x). Live trading (exec) is a separate switch and stays off.
export const MAINNET_ONLY = Object.freeze(['pacifica', 'bybit', 'binance', 'ondo']);

// owner 2026-11-20 "테스트넷은 이제 하지않는다": the gate is off for every venue. Mainnet checks go straight with the same
// $30 cap, flat start guard and 1x. The old rule stays below as testnetGateStrict (unused) so it can come back by import.
export const TESTNET_GATE_ON = false;
export function testnetGate(rec, venue = rec?.venue) {
  if (!TESTNET_GATE_ON) return null;
  return testnetGateStrict(rec, venue);
}
export function testnetGateStrict(rec, venue = rec?.venue) {
  if (MAINNET_ONLY.includes(venue)) return null;
  if (!rec) return '테스트넷 기록 없음 (먼저 node scripts/venuecheck.mjs <venue>)';
  const ran = (rec.checks || []).filter((c) => (c.net ?? 'testnet') === 'testnet' && c.status !== 'BLOCKED').length;
  if (!ran) return `테스트넷 점검이 실제로 돌지 않음 (${rec.status ?? '상태 없음'}${rec.note ? `: ${rec.note}` : ''})`;
  if ((rec.checks || []).some((c) => c.id === 'auth' && (c.net ?? 'testnet') === 'testnet' && c.status !== 'PASS')) return '테스트넷 인증부터 통과 못 함';
  return null;
}

export function mergeMainnet(rec, main) {
  const base = rec ?? { venue: main.venue, checks: [] };
  const out = { ...base, mainnet: { at: main.at ?? null, status: main.status ?? null, note: main.note ?? null, checks: main.checks || [] } };
  if (!main.checks?.length) return out; // no_keys, no_mainnet_mode, crash: testnet record unchanged, reason kept under mainnet
  const by = new Map(main.checks.map((c) => [c.id, c]));
  const old = new Map((base.checks || []).map((c) => [c.id, c]));
  out.checks = CHECKS.map((id) => {
    const t = old.get(id), m = by.get(id);
    if (t?.status === 'PASS') return t;
    if (m) return { ...m, net: 'mainnet' };
    return t ?? { id, status: 'BLOCKED', note: '실행 안 됨' };
  });
  const sts = out.checks.map((c) => c.status);
  out.status = sts.every((s) => s === 'PASS') ? 'pass' : (sts.includes('FAIL') ? 'fail' : 'blocked');
  out.functional_ok = out.status === 'pass';
  out.nets = [...new Set(out.checks.map((c) => c.net ?? 'testnet'))];
  if (['no_keys', 'no_testnet'].includes(base.status)) out.note = main.note ?? null; // the testnet "no keys" note no longer applies
  delete out.file;
  return out;
}

// Watch mode (owner 2026-11-20 "계속해서 테스트 ㄱㄱ 데이터 쌓고, 실거래는 아직 멈추라"): read only mainnet checks (auth,
// balance, specs, size guard; no order, cancel, leverage or cleanup call) appended one line per venue per run to
// <venue>/watch.jsonl. Never touches <date>.json or functional.json.
export const WATCH_CHECKS = Object.freeze(['auth', 'balance_positions', 'specs', 'size_guard']);

export function watchRow(r, at = new Date().toISOString()) {
  const checks = (r.checks || []).map((c) => ({ id: c.id, status: c.status, ms: c.ms ?? null }));
  const bal = (r.checks || []).find((c) => c.id === 'balance_positions');
  const eq = String(bal?.note ?? '').match(/\$([0-9.Ee+-]+)/);
  return {
    at, venue: r.venue, status: r.status ?? 'fail', sym: r.sym ?? null, note: r.note ?? null,
    auth: checks.find((c) => c.id === 'auth')?.status ?? null,
    equity: eq ? Number(eq[1]) : null,
    spec_diff: Array.isArray(r.spec_diff) ? r.spec_diff.length : null,
    positions: r.final_positions && typeof r.final_positions === 'object' ? r.final_positions : null,
    ms_total: checks.reduce((a, c) => a + (c.ms ?? 0), 0),
    checks,
  };
}

// per venue over the rows: runs, auth PASS share, last equity, worst and median check time, spec drift count
export function watchSummary(rows) {
  const by = new Map();
  for (const w of rows) {
    const v = by.get(w.venue) ?? { venue: w.venue, runs: 0, auth_pass: 0, fails: 0, ms: [], drift: 0, last_at: null, equity: null };
    v.runs++;
    if (w.auth === 'PASS') v.auth_pass++;
    if (w.status === 'fail') v.fails++;
    v.ms.push(w.ms_total ?? 0);
    if (w.spec_diff) v.drift++;
    if (!v.last_at || w.at > v.last_at) { v.last_at = w.at; v.equity = w.equity; }
    by.set(w.venue, v);
  }
  return [...by.values()].map((v) => {
    const ms = [...v.ms].sort((a, b) => a - b);
    return { venue: v.venue, runs: v.runs, auth_pass_pct: Math.round((100 * v.auth_pass) / v.runs), fails: v.fails, drift_runs: v.drift,
      ms_median: ms[Math.floor(ms.length / 2)] ?? null, ms_max: ms.at(-1) ?? null, last_at: v.last_at, equity: v.equity };
  }).sort((a, b) => a.venue.localeCompare(b.venue));
}
