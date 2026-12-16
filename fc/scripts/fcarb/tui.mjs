#!/usr/bin/env node
// fcarb live terminal screen: what the paper arbitrage bot sees now, the opportunities it has logged, and its judgement.
//   node scripts/fcarb/tui.mjs                 interactive (keys below), refreshes every 2 s
//   node scripts/fcarb/tui.mjs --once [--view N] [--width W]   print one screen and exit (no TTY needed)
// Keys: 1..6 views · tab next view · c class filter · m kind TT/MT · t show KRW track rows · j/k or arrows scroll
//       g top · b bell on a new lasting TT opportunity · q quit
// Read only on ARB_DIR (FCARB_DIR overrides): live.json (2 s), census / feeds / state / carry (30 s), opps.jsonl,
// trades.jsonl, carry_hist.jsonl. No network, no dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { ARB_DIR, P } from '../../lib/fcarb/config.mjs';
import { readTrades, summarize, byMode } from '../../lib/fcarb/stats.mjs';

const dir = process.env.FCARB_DIR || ARB_DIR;
const argv = process.argv.slice(2);
const arg = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const ONCE = argv.includes('--once') || !process.stdout.isTTY;

// ---------------- text helpers (Hangul and CJK take two cells)
const ESC = '\x1b[';
const wide = (cp) => (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6);
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
const width = (s) => { let w = 0; for (const ch of stripAnsi(String(s))) w += wide(ch.codePointAt(0)) ? 2 : 1; return w; };
function cut(s, w) {                                     // truncate keeping ANSI codes, by display width
  s = String(s); let out = '', n = 0;
  for (let i = 0; i < s.length;) {
    const m = s.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/);
    if (m) { out += m[0]; i += m[0].length; continue; }
    const ch = String.fromCodePoint(s.codePointAt(i)); const cw = wide(ch.codePointAt(0)) ? 2 : 1;
    if (n + cw > w) break;
    out += ch; n += cw; i += ch.length;
  }
  return out;
}
const pad = (s, w, right = false) => { s = cut(s, w); const g = ' '.repeat(Math.max(0, w - width(s))); return right ? g + s : s + g; };
const C = { dim: (s) => `${ESC}2m${s}${ESC}22m`, b: (s) => `${ESC}1m${s}${ESC}22m`, g: (s) => `${ESC}32m${s}${ESC}39m`, r: (s) => `${ESC}31m${s}${ESC}39m`,
  y: (s) => `${ESC}33m${s}${ESC}39m`, c: (s) => `${ESC}36m${s}${ESC}39m`, m: (s) => `${ESC}35m${s}${ESC}39m`, inv: (s) => `${ESC}7m${s}${ESC}27m` };
const num = (x, d = 1) => (x == null || !Number.isFinite(+x) ? '' : (+x).toFixed(d));
const sgn = (x, d = 1) => (x == null || !Number.isFinite(+x) ? C.dim('·') : +x > 0 ? C.g(num(x, d)) : +x < 0 ? C.r(num(x, d)) : num(x, d));
const kst = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour12: false, timeZone: 'Asia/Seoul' });
const ago = (s) => (s == null ? '' : s < 90 ? `${Math.round(s)}초` : s < 5400 ? `${Math.round(s / 60)}분` : s < 172800 ? `${(s / 3600).toFixed(1)}시간` : `${Math.round(s / 86400)}일`);
const VS = { hyperliquid: 'HL', lighter: 'LIT', extended: 'EXT', pacifica: 'PAC', binance: 'BN', bybit: 'BY', binance_spot: 'BNs', bybit_spot: 'BYs', hl_spot: 'HLs', upbit: 'UPB' };
const vs = (v) => VS[v] || v || '';
const pairName = (key) => { const [c, a, b] = String(key).split('|'); return `${c} ${vs(a)}/${vs(b)}`; };
const CLS_KO = { crypto: '선물×선물', rwa: 'RWA', basis: '현물×선물', spot_x: '현물×현물', krw: '원화' };
const SPARK = '▁▂▃▄▅▆▇█';
const spark = (xs) => { const mx = Math.max(1, ...xs); return xs.map((x) => (x ? SPARK[Math.min(7, Math.floor((x / mx) * 7.999))] : C.dim('·'))).join(''); };

function table(rows, cols, W) {
  // cols: [header, getter(row) → string (may be colored), width, right]
  const fixed = cols.reduce((a, c) => a + c[2] + 1, 0);
  const scale = fixed > W ? W / fixed : 1;
  const ws = cols.map((c) => Math.max(3, Math.floor(c[2] * scale)));
  const line = (cells) => cells.map((x, i) => pad(x, ws[i], cols[i][3])).join(' ');
  return [C.dim(line(cols.map((c) => c[0]))), ...rows.map((r) => line(cols.map((c) => c[1](r) ?? '')))];
}

// ---------------- data
const rd = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
const D = { live: null, census: null, feeds: null, state: null, carry: null, trades: [], opps: [], carryHist: [], loadedSlow: 0, oppOff: 0, oppIno: null };
const OPP_KEEP_MS = 7 * 86400_000;
function readJsonl(file, fromOff, maxBytes = 30e6) {
  try {
    const st = fs.statSync(file);
    let off = fromOff;
    if (off > st.size) off = 0;                          // rotated or truncated
    if (off === 0 && st.size > maxBytes) off = st.size - maxBytes;
    if (off >= st.size) return { rows: [], off: st.size, ino: st.ino };
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(st.size - off); fs.readSync(fd, buf, 0, buf.length, off); fs.closeSync(fd);
    const text = buf.toString('utf8'); const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) return { rows: [], off, ino: st.ino };
    const rows = [];
    for (const l of text.slice(0, lastNl).split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch {} }
    return { rows, off: off + Buffer.byteLength(text.slice(0, lastNl + 1)), ino: st.ino };
  } catch { return { rows: [], off: 0, ino: null }; }
}
function load(force = false) {
  D.live = rd('live.json') || D.live;
  const now = Date.now();
  const f = path.join(dir, 'opps.jsonl');
  let ino = null; try { ino = fs.statSync(f).ino; } catch {}
  if (ino !== D.oppIno) { D.oppOff = 0; D.opps = []; D.oppIno = ino; }
  const r = readJsonl(f, D.oppOff);
  D.oppOff = r.off;
  if (r.rows.length) { D.newOpps = r.rows; D.opps.push(...r.rows); }
  else D.newOpps = [];
  if (D.opps.length && D.opps[0].t1 < now - OPP_KEEP_MS) D.opps = D.opps.filter((o) => o.t1 >= now - OPP_KEEP_MS);
  if (!force && now - D.loadedSlow < 10_000) return;
  D.loadedSlow = now;
  D.census = rd('census.json') || D.census; D.feeds = rd('feeds.json') || D.feeds; D.state = rd('state.json') || D.state; D.carry = rd('carry.json') || D.carry;
  D.trades = readTrades(dir);
  const ch = readJsonl(path.join(dir, 'carry_hist.jsonl'), 0, 3e6).rows;
  D.carryHist = ch.filter((h) => h.t >= now - 86400_000);
}

// ---------------- derived judgements
// opportunity board per pair over a window: how often, how long, how big, and a plain verdict
function oppBoard(opps, sinceMs, kindSel) {
  const by = new Map();
  for (const o of opps) {
    if (o.t1 < sinceMs || (kindSel !== 'all' && o.kind !== kindSel)) continue;
    const k = `${o.kind}|${o.key}`;
    const x = by.get(k) || { kind: o.kind, key: o.key, cls: o.cls, track: o.track, n: 0, s: 0, best: -Infinity, peaks: [], last: 0, depth: [], lasting: 0 };
    x.n++; x.s += o.dur_s; x.best = Math.max(x.best, o.peak_bp); x.peaks.push(o.peak_bp); x.last = Math.max(x.last, o.t1);
    if (o.depth_usd != null) x.depth.push(o.depth_usd);
    if (o.dur_s >= 3) x.lasting++;
    by.set(k, x);
  }
  return [...by.values()].map((x) => {
    const med = x.peaks.sort((a, b) => a - b)[x.peaks.length >> 1];
    const dep = x.depth.sort((a, b) => a - b)[x.depth.length >> 1];
    // verdict: repeat = comes back and lasts long enough for a human to act on it with real size
    let v = '일회';
    if (x.track) v = '추적';
    else if (x.lasting >= 5 && med >= P.min_edge_bps && (dep == null || dep >= 2 * P.notional_usd)) v = C.g('반복·볼만');
    else if (x.lasting >= 2) v = C.y('가끔');
    else if (x.n >= 5) v = C.dim('깜빡임');
    return { ...x, med, dep, v };
  }).sort((a, b) => b.lasting - a.lasting || b.s - a.s);
}
function classSummary() {
  const out = {};
  for (const c of D.census?.rows || []) {
    const o = (out[c.cls] ||= { cls: c.cls, pairs: 0, ready: 0, ttPosW: 0, readyN: 0, best: null, opp24: 0, oppS: 0 });
    o.pairs++;
    if (c.ready) { o.ready++; o.readyN += c.ready; o.ttPosW += (c.tt_pos || 0) * c.ready; if (c.tt_best != null && (o.best == null || c.tt_best > o.best)) o.best = c.tt_best; }
  }
  const since = Date.now() - 86400_000;
  for (const o of D.opps) if (o.t1 >= since && o.kind === 'TT' && out[o.cls]) { out[o.cls].opp24++; out[o.cls].oppS += o.dur_s; }
  return Object.values(out);
}
function krwRows() {
  const rows = (D.census?.rows || []).filter((c) => c.cls === 'krw' && c.n > 0 && c.mu != null).map((c) => ({ coin: c.coin, ref: c.B === 'upbit' ? c.A : c.B, prem: -c.mu, sigma: c.sigma, n: c.n }));
  return { ok: rows.filter((x) => Math.abs(x.prem) <= 1000).sort((a, b) => b.prem - a.prem), bad: rows.filter((x) => Math.abs(x.prem) > 1000) };
}
function carryRows() {
  return (D.carry?.rows || []).filter((x) => x.bp_h > 0).slice(0, 60).map((x) => {
    const seen = D.carryHist.map((h) => h.rows.find(([c, k, L, S]) => c === x.coin && k === x.kind && L === x.L && S === x.S));
    const held = seen.filter((s) => s && s[4] >= x.bp_h / 2).length;
    return { ...x, persist: D.carryHist.length ? (100 * held) / D.carryHist.length : null, polls: D.carryHist.length, flag: x.bp_h > 10 ? C.y('확인') : x.payback_h != null && x.payback_h <= 24 && D.carryHist.length >= 6 && held / D.carryHist.length >= 0.8 ? C.g('지속') : '' };
  });
}
function alerts() {
  const out = [], now = Date.now();
  const liveAge = D.live ? (now - D.live.t) / 1000 : null;
  if (liveAge == null) out.push(C.r('live.json 없음: 봇이 아직 새 버전으로 안 돌았음'));
  else if (liveAge > 15) out.push(C.r(`봇 화면 갱신 ${ago(liveAge)} 전에 멈춤 (launchd com.perpdexlab.fcarb 확인)`));
  for (const [v, f] of Object.entries(D.feeds?.feeds || {})) {
    if (f.last_msg_s != null && f.last_msg_s > 30) out.push(C.r(`${vs(v)} 메시지 ${f.last_msg_s}초 끊김`));
    else if (v !== 'upbit' && f.books && f.fresh / f.books < 0.8) out.push(C.y(`${vs(v)} 신선한 호가 ${f.fresh}/${f.books}`));
    if (f.lag_ms != null && f.lag_ms > P.max_feed_lag_ms) out.push(C.y(`${vs(v)} 지연 ${f.lag_ms}ms, 거래 제외 중`));
  }
  const k = krwRows();
  if (k.bad.length) out.push(C.dim(`원화 이름 불일치 제외: ${k.bad.map((x) => x.coin).join(' ')}`));
  const cf = (D.carry?.rows || []).filter((x) => x.bp_h > 10);
  if (cf.length) out.push(C.dim(`펀딩 이상치 확인 필요: ${[...new Set(cf.map((x) => x.coin))].join(' ')}`));
  for (const x of D.state?.paused || []) out.push(C.y(`${x.coin} 연속 손실로 쉼 (${kst(x.until)} 까지)`));
  return out;
}

// ---------------- views
const VIEWS = ['한눈에', '지금 기회', '기회 기록', '펀딩 캐리', '김프', '거래·판정'];
const UI = { view: Number(arg('--view', 1)) - 1, cls: 'all', kind: 'TT', track: false, scroll: 0, bell: false, msg: '' };
const CLS_CYCLE = ['all', 'crypto', 'basis', 'spot_x', 'rwa', 'krw'];
const clsOk = (r) => (UI.cls === 'all' || r.cls === UI.cls) && (UI.track || UI.cls === 'krw' || !r.track);

function vOverview(W) {
  const L = [], now = Date.now();
  const st = D.state, live = D.live;
  L.push(C.b('거래소 피드'));
  const feeds = Object.entries(D.feeds?.feeds || {}).map(([v, f]) => ({ v, ...f }));
  L.push(...table(feeds, [
    ['거래소', (r) => vs(r.v), 6], ['코인', (r) => r.coins, 4, true], ['호가', (r) => `${r.fresh ?? 0}/${r.books ?? 0}`, 7, true],
    ['지연ms', (r) => (r.lag_ms == null ? C.dim('·') : r.lag_ms > P.max_feed_lag_ms ? C.r(r.lag_ms) : r.lag_ms), 6, true],
    ['마지막', (r) => (r.last_msg_s > 30 ? C.r(`${r.last_msg_s}s`) : `${r.last_msg_s ?? ''}s`), 6, true], ['펀딩', (r) => r.funding_n, 4, true]], Math.min(W, 46)));
  L.push('');
  L.push(C.b('쌍 종류별 (24시간 TT 기회 = 모든 비용 뒤 이익이 났던 구간)'));
  L.push(...table(classSummary(), [
    ['종류', (r) => CLS_KO[r.cls] || r.cls, 9], ['쌍', (r) => r.pairs, 4, true], ['준비', (r) => r.ready, 4, true],
    ['순이익표본%', (r) => (r.cls === 'krw' ? C.dim('추적만') : r.readyN ? num((100 * r.ttPosW) / r.readyN, 3) : ''), 10, true], ['최고bp', (r) => (r.cls === 'krw' ? C.dim('김프 화면') : sgn(r.best, 1)), 9, true],
    ['기회24h', (r) => r.opp24, 7, true], ['지속초', (r) => r.oppS, 6, true]], W));
  L.push('');
  const hours = Array(24).fill(0), hoursMT = Array(24).fill(0);
  for (const o of D.opps) { const h = Math.floor((now - o.t1) / 3600_000); if (h >= 0 && h < 24 && !o.track) (o.kind === 'TT' ? hours : hoursMT)[23 - h]++; }
  L.push(`${C.b('기회 24시간')}  TT ${spark(hours)} ${hours.reduce((a, b) => a + b, 0)}건   MT ${spark(hoursMT)} ${hoursMT.reduce((a, b) => a + b, 0)}건  ${C.dim('(왼쪽 24시간 전 → 오른쪽 지금)')}`);
  L.push('');
  const al = alerts();
  L.push(C.b(`경보 ${al.length ? al.length : C.g('없음')}`));
  for (const a of al.slice(0, 8)) L.push(`  ${a}`);
  L.push('');
  const open = (live?.open || []).filter((o) => !o.track);
  L.push(C.b(`지금 열린 기회 ${open.length}`) + (open.length ? '' : C.dim('  (없음: 수수료·호가 폭을 넘는 격차가 지금은 없음)')));
  for (const o of open.slice(0, 5)) L.push(`  ${o.kind === 'TT' ? C.g('TT') : C.c('MT')} ${pad(pairName(o.key), 22)} ${vs(o.L)}매수→${vs(o.S)}매도  ${sgn(o.peak_bp, 2)}bp  ${ago(o.age_s)}째  호가깊이 $${o.depth_usd ?? '?'}`);
  L.push('');
  const pos = st?.positions || [];
  const c = st?.counters || {};
  L.push(`${C.b('페이퍼 포지션')} ${pos.length}  ${C.dim(`TT 진입 ${c.ttEntries ?? 0} · 견적 ${c.quotes ?? 0} · 체결 ${c.fills ?? 0} · 헤지 실패 ${c.hedgeMiss ?? 0} · 고아 ${c.orphans ?? 0}`)}`);
  return L;
}

function vNow(W) {
  const L = [], live = D.live || { open: [], near: [] };
  const open = live.open.filter((o) => clsOk(o) && (UI.kind === 'all' || o.kind === UI.kind));
  L.push(C.b(`열린 기회 ${open.length}`) + C.dim('  peak = 진입했다면 모든 비용 뒤 기대 순이익 bp (MT 는 지정가가 호가 안쪽으로 들어온 bp)'));
  L.push(...table(open, [
    ['종류', (r) => (r.kind === 'TT' ? C.g('TT') : C.c('MT')), 4], ['쌍', (r) => pairName(r.key), 22], ['분류', (r) => CLS_KO[r.cls], 9],
    ['방향', (r) => `${vs(r.L)}↑ ${vs(r.S)}↓`, 11], ['지속', (r) => ago(r.age_s), 6, true], ['peak', (r) => sgn(r.peak_bp, 2), 7, true],
    ['z', (r) => num(r.z, 1), 5, true], ['깊이$', (r) => r.depth_usd ?? '', 8, true]], W));
  L.push('');
  const near = (live.near || []).filter(clsOk);
  L.push(C.b(`가장 가까운 쌍 (지금 기대 순이익 순, 가격 잡힌 ${live.priced ?? 0}쌍 중)`) + C.dim('  0 위로 올라오면 기회'));
  L.push(...table(near, [
    ['쌍', (r) => pairName(r.key) + (r.track ? C.dim(' 추적') : ''), 24], ['분류', (r) => CLS_KO[r.cls], 9], ['지금bp', (r) => sgn(r.ev, 2), 7, true],
    ['5분최고', (r) => sgn(r.ev5m, 2), 7, true], ['오프셋μ', (r) => num(r.mu, 1), 8, true], ['σ', (r) => num(r.sigma, 1), 5, true],
    ['반감기', (r) => (r.tau_s == null ? '' : ago(r.tau_s)), 6, true], ['기회수', (r) => r.opp_n || '', 5, true]], W));
  return L;
}

function vLog(W) {
  const L = [], now = Date.now();
  const sel = D.opps.filter((o) => clsOk(o) && (UI.kind === 'all' || o.kind === UI.kind));
  const board = oppBoard(sel, now - 86400_000, 'all');
  L.push(C.b(`24시간 쌍별 판별 ${board.length}쌍`) + C.dim('  반복·볼만 = 3초 이상 지속 5회+, 중앙 peak ≥ 최소 이익, 호가 깊이 ≥ 2배 주문'));
  L.push(...table(board.slice(0, 25), [
    ['판정', (r) => r.v, 8], ['종류', (r) => r.kind, 3], ['쌍', (r) => pairName(r.key), 22], ['분류', (r) => CLS_KO[r.cls], 9],
    ['횟수', (r) => r.n, 5, true], ['3초+', (r) => r.lasting, 5, true], ['총초', (r) => r.s, 6, true], ['중앙bp', (r) => sgn(r.med, 2), 7, true],
    ['최고bp', (r) => sgn(r.best, 2), 7, true], ['깊이$', (r) => (r.dep == null ? '' : Math.round(r.dep)), 7, true], ['마지막', (r) => ago((now - r.last) / 1000) + ' 전', 8, true]], W));
  L.push('');
  L.push(C.b('최근 기회 구간'));
  L.push(...table(sel.slice(-40).reverse(), [
    ['시각', (r) => kst(r.t0), 8], ['종류', (r) => r.kind, 3], ['쌍', (r) => pairName(r.key), 22], ['방향', (r) => `${vs(r.L)}↑ ${vs(r.S)}↓`, 11],
    ['지속', (r) => `${r.dur_s}s`, 5, true], ['peak', (r) => sgn(r.peak_bp, 2), 7, true], ['평균', (r) => sgn(r.mean_bp, 2), 7, true],
    ['단순bp', (r) => sgn(r.raw_bp, 1), 7, true], ['z', (r) => num(r.z_peak, 1), 5, true], ['깊이$', (r) => r.depth_usd ?? '', 7, true]], W));
  L.push(C.dim('  단순bp = 격차에서 수수료 4번만 뺀 값 (깃허브 봇들이 흔히 보는 숫자). peak 는 호가 폭·지연·되돌림 기대까지 뺀 값.'));
  return L;
}

function vCarry(W) {
  const rows = carryRows();
  const L = [C.b(`펀딩 캐리 (추적만, 테이커 4번 비용 기준) 기록 ${D.carryHist.length}회/24h`) + C.dim('  지속 = 회수 24시간 이내 + 24시간 중 80% 이상 유지')];
  L.push(...table(rows, [
    ['표시', (r) => r.flag, 4], ['코인', (r) => r.coin, 9], ['형태', (r) => (r.kind === 'spot_perp' ? '현물+숏' : '롱+숏'), 7],
    ['롱', (r) => vs(r.L), 4], ['숏', (r) => vs(r.S), 4], ['bp/시간', (r) => num(r.bp_h, 3), 8, true], ['연%', (r) => num(r.apr_pct, 0), 6, true],
    ['비용bp', (r) => num(r.cost_bp, 1), 6, true], ['회수시간', (r) => num(r.payback_h, 1), 8, true], ['유지%', (r) => num(r.persist, 0), 5, true]], W));
  if (D.carry?.t) L.push(C.dim(`  마지막 갱신 ${kst(D.carry.t)} (10분마다)`));
  return L;
}

function vKrw(W) {
  const { ok, bad } = krwRows();
  const med = ok.length ? ok.map((x) => x.prem).sort((a, b) => a - b)[ok.length >> 1] : null;
  const L = [C.b(`업비트 원화 프리미엄 ${ok.length}개 코인`) + `  중앙 ${sgn(med, 1)}bp  USDT/KRW ${D.feeds?.usdt_krw ?? '?'}` + C.dim('  + 면 업비트가 비쌈 (KRW 를 USDT 로 환산)')];
  const bw = Math.max(10, Math.min(40, W - 40)), half = bw >> 1, S = 60;
  for (const x of ok) {
    const n = Math.min(half, Math.round((Math.abs(x.prem) / S) * half));
    const bar = x.prem >= 0 ? ' '.repeat(half) + '│' + C.g('█'.repeat(n)) : ' '.repeat(half - n) + C.r('█'.repeat(n)) + '│';
    L.push(`${pad(x.coin, 8)} ${pad(sgn(x.prem, 1), 7, true)}bp  ${bar}  ${C.dim(`σ ${num(x.sigma, 1)} vs ${vs(x.ref)}`)}`);
  }
  if (bad.length) L.push(C.dim(`이름 불일치로 제외 (같은 기호 다른 토큰): ${bad.map((x) => `${x.coin} ${num(x.prem, 0)}`).join(', ')}`));
  L.push(C.dim(`막대 끝 = ±${S}bp. 원화 차익은 업비트 입출금·KRW 필요, 지금은 추적만.`));
  return L;
}

function vTrades(W) {
  const L = [], pos = D.state?.positions || [];
  L.push(C.b(`페이퍼 포지션 ${pos.length}`));
  L.push(...table(pos, [['id', (r) => r.id, 18], ['상태', (r) => r.state, 9], ['롱', (r) => vs(r.L), 4], ['숏', (r) => vs(r.S), 4], ['보유', (r) => ago(r.held_s), 6, true], ['z', (r) => num(r.entry?.z, 1), 5, true], ['기대bp', (r) => num(r.entry?.ev, 1), 6, true]], W));
  L.push('');
  const g = summarize(D.trades);
  L.push(C.b(`판정 게이트 (거래 ${D.trades.length}건)`) + C.dim('  candidate = n≥30·평균>0·부트스트랩≥0.9·두 반 모두 양수, 실거래는 이것 + 운영자 승인'));
  L.push(...table(g, [['판정', (r) => (r.verdict === 'candidate' ? C.g(r.verdict) : r.verdict === 'reject' ? C.r(r.verdict) : r.verdict), 9], ['버킷', (r) => r.bucket, 34], ['n', (r) => r.n, 4, true], ['평균bp', (r) => sgn(r.mean_bp, 2), 7, true], ['승률', (r) => r.win, 5, true], ['P', (r) => r.p_boot, 5, true], ['고아', (r) => r.orphan, 4, true]], W));
  L.push('');
  L.push(C.b('최근 거래'));
  L.push(...table(D.trades.slice(-15).reverse(), [['종료', (r) => kst(r.t_close), 8], ['방식', (r) => r.mode, 3], ['코인', (r) => r.coin, 8], ['롱', (r) => vs(r.L), 4], ['숏', (r) => vs(r.S), 4], ['이유', (r) => r.reason, 10], ['bp', (r) => sgn(r.pnl_bp, 2), 7, true], ['보유', (r) => `${r.hold_s}s`, 6, true]], W));
  const bm = byMode(D.trades);
  if (bm && Object.keys(bm).length) L.push(C.dim(`  방식별 ${JSON.stringify(bm)}`));
  return L;
}

function render() {
  const W = Number(arg('--width', 0)) || process.stdout.columns || 120;
  const H = ONCE ? 10_000 : process.stdout.rows || 40;
  const now = Date.now();
  const liveAge = D.live ? Math.round((now - D.live.t) / 1000) : null;
  const up = D.state?.started_at ? ago((now - Date.parse(D.state.started_at)) / 1000) : '?';
  const head = `${C.b('fcarb')} ${D.state?.v ?? ''}  ${kst(now)}  가동 ${up}  쌍 ${D.state?.pairs ?? '?'}  ` +
    `${liveAge == null ? C.r('live 없음') : liveAge > 15 ? C.r(`live ${liveAge}s 전`) : C.g('live')}  ${C.dim('페이퍼 전용')}`;
  const tabs = VIEWS.map((v, i) => (i === UI.view ? C.inv(` ${i + 1} ${v} `) : C.dim(` ${i + 1} ${v} `))).join('');
  const filt = C.dim(`분류 ${UI.cls === 'all' ? '전체' : CLS_KO[UI.cls]} · 종류 ${UI.kind} · 원화 ${UI.track ? '보임' : '숨김'}${UI.bell ? ' · 알림음 켬' : ''}`);
  const body = [vOverview, vNow, vLog, vCarry, vKrw, vTrades][UI.view](W);
  const foot = C.dim('1~6 화면 · tab 다음 · c 분류 · m TT/MT · t 원화 · j/k 스크롤 · b 알림음 · q 끝') + (UI.msg ? `  ${C.y(UI.msg)}` : '');
  const room = H - 4;
  UI.scroll = Math.max(0, Math.min(UI.scroll, Math.max(0, body.length - room)));
  const shown = ONCE ? body : body.slice(UI.scroll, UI.scroll + room);
  const lines = [head, tabs + '  ' + filt, ...shown.map((l) => cut(l, W))];
  if (ONCE) { process.stdout.write(stripAnsiIf(lines.join('\n')) + '\n'); return; }
  while (lines.length < H - 1) lines.push('');
  lines.push(cut(foot, W));
  process.stdout.write(`${ESC}H` + lines.map((l) => l + `${ESC}K`).join('\n') + `${ESC}J`);
}
const stripAnsiIf = (s) => (argv.includes('--color') ? s : stripAnsi(s));

// ---------------- main
load(true);
if (ONCE) { render(); process.exit(0); }

const out = process.stdout;
out.write(`${ESC}?1049h${ESC}?25l`);
const bye = () => { out.write(`${ESC}?25h${ESC}?1049l`); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
process.stdin.on('data', (k) => {
  const room = (out.rows || 40) - 4;
  if (k === 'q' || k === '\x03') return bye();
  if (k >= '1' && k <= String(VIEWS.length)) { UI.view = +k - 1; UI.scroll = 0; }
  else if (k === '\t') { UI.view = (UI.view + 1) % VIEWS.length; UI.scroll = 0; }
  else if (k === '\x1b[Z') { UI.view = (UI.view + VIEWS.length - 1) % VIEWS.length; UI.scroll = 0; }
  else if (k === 'c') { UI.cls = CLS_CYCLE[(CLS_CYCLE.indexOf(UI.cls) + 1) % CLS_CYCLE.length]; UI.scroll = 0; }
  else if (k === 'm') UI.kind = UI.kind === 'TT' ? 'MT' : UI.kind === 'MT' ? 'all' : 'TT';
  else if (k === 't') UI.track = !UI.track;
  else if (k === 'b') UI.bell = !UI.bell;
  else if (k === 'j' || k === '\x1b[B') UI.scroll++;
  else if (k === 'k' || k === '\x1b[A') UI.scroll = Math.max(0, UI.scroll - 1);
  else if (k === ' ' || k === '\x1b[6~') UI.scroll += room;
  else if (k === '\x1b[5~') UI.scroll = Math.max(0, UI.scroll - room);
  else if (k === 'g') UI.scroll = 0;
  else if (k === 'r') load(true);
  render();
});
out.on('resize', render);
setInterval(() => {
  load();
  const hit = (D.newOpps || []).filter((o) => o.kind === 'TT' && !o.track && o.dur_s >= 3);
  if (hit.length) { UI.msg = `새 기회 ${hit.map((o) => `${pairName(o.key)} ${o.peak_bp}bp ${o.dur_s}s`).slice(0, 2).join(', ')} (${kst(Date.now())})`; if (UI.bell) out.write('\x07'); }
  render();
}, 2_000);
render();
