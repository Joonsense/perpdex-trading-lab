// Terminal view of the auto trading track (fctui). Pure: every function takes data and a width and returns lines.
// No I/O here, so the layout is testable with fixtures. Hangul and other wide characters count as 2 columns.
import FMT from '../fmt.mjs';
import { balancePlan } from '../fcopp/balances.mjs';

const NO_COLOR = !!process.env.NO_COLOR;
const esc = (n) => (s) => (NO_COLOR ? String(s) : `\x1b[${n}m${s}\x1b[0m`);
// fc-plan stage 1 item 4: venues whose balance read failed are shown as 미확인, not folded into the total as 0
const unk = (r) => (r?.equity_unknown?.length ? ` (미확인 ${r.equity_unknown.join(',')})` : '');
export const C = {
  dim: esc('2'), bold: esc('1'), inv: esc('7'),
  red: esc('31'), green: esc('32'), yellow: esc('33'), blue: esc('34'), magenta: esc('35'), cyan: esc('36'), gray: esc('90'),
  alarm: esc('1;97;41'),
  bred: esc('1;31'), bgreen: esc('1;32'), byellow: esc('1;33'), bcyan: esc('1;36'), bmagenta: esc('1;35'),
};

const ANSI = /\x1b\[[0-9;]*m/g;
export const strip = (s) => String(s).replace(ANSI, '');
function cw(cp) {
  if (cp === 0x200b || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x200c && cp <= 0x200f) || cp === 0xfe0f) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || cp >= 0x20000) return 2;
  return 1;
}
export const width = (s) => { let w = 0; for (const ch of strip(s)) w += cw(ch.codePointAt(0)); return w; };

// Cut plain text to w columns (ellipsis when cut) and pad to exactly w.
export function fit(text, w, align = 'left') {
  const s = String(text ?? '');
  if (w <= 0) return '';
  let out = '', used = 0;
  const full = width(s);
  if (full > w) {
    for (const ch of s) { const c = cw(ch.codePointAt(0)); if (used + c > w - 1) break; out += ch; used += c; }
    return out + '…' + ' '.repeat(Math.max(0, w - used - 1));
  }
  const pad = ' '.repeat(w - full);
  return align === 'right' ? pad + s : s + pad;
}

// Clip a line that may carry ANSI codes to w visible columns.
export function clip(line, w) {
  let out = '', used = 0, i = 0;
  const s = String(line);
  while (i < s.length) {
    if (s[i] === '\x1b') { const m = s.slice(i).match(/^\x1b\[[0-9;]*m/); if (m) { out += m[0]; i += m[0].length; continue; } }
    const cp = s.codePointAt(i); const ch = String.fromCodePoint(cp); const c = cw(cp);
    if (used + c > w) break;
    out += ch; used += c; i += ch.length;
  }
  return out + (NO_COLOR ? '' : '\x1b[0m');
}

const SPARK = '▁▂▃▄▅▆▇█';
export function spark(vals, w = 40) {
  const v = vals.filter(Number.isFinite);
  if (!v.length) return '';
  const pts = v.length > w ? Array.from({ length: w }, (_, i) => v[Math.floor((i * v.length) / w)]) : v;
  const lo = Math.min(...pts), hi = Math.max(...pts);
  return pts.map((x) => SPARK[hi === lo ? 3 : Math.round(((x - lo) / (hi - lo)) * 7)]).join('');
}

export const num = (x, d = 0) => (x == null || !Number.isFinite(Number(x)) ? '·' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
export const sgn = (x, d = 1, unit = '') => (x == null || !Number.isFinite(Number(x)) ? '·' : unit === '$' ? `${x > 0 ? '+' : x < 0 ? '-' : ''}$${num(Math.abs(x), d)}` : `${x > 0 ? '+' : ''}${num(x, d)}${unit}`);
const pn = (x, s) => (x == null || !Number.isFinite(Number(x)) ? C.gray(s) : x > 0 ? C.green(s) : x < 0 ? C.red(s) : s);
export function ago(t, now = Date.now()) {
  const ms = now - (typeof t === 'number' ? t : Date.parse(t));
  if (!Number.isFinite(ms)) return '·';
  const m = Math.round(ms / 60000);
  if (m < 1) return '방금'; if (m < 60) return `${m}분 전`;
  const h = ms / 3600000; if (h < 48) return `${Math.round(h * 10) / 10}시간 전`;
  return `${Math.round(h / 24)}일 전`;
}

export const STATUS = {
  real: { ko: '실전 가능', color: C.bgreen, mark: '◆' },
  promising: { ko: '유망', color: C.byellow, mark: '▲' },
  watching: { ko: '지켜봄', color: C.cyan, mark: '○' },
  rejected: { ko: '기각', color: C.gray, mark: '×' },
};
const stTag = (s, w = 9) => { const d = STATUS[s] || { ko: s, color: (x) => x, mark: '?' }; return d.color(fit(`${d.mark} ${d.ko}`, w)); };

export const TABS = [
  { key: '1', id: 'home', ko: '한눈에' },
  { key: '2', id: 'board', ko: '판정판' },
  { key: '3', id: 'desk', ko: '데스크' },
  { key: '4', id: 'ops', ko: '운영' },
  { key: '5', id: 'farm', ko: '포인트·캐리' },
  { key: '6', id: 'check', ko: '사전 검증' },
  { key: '7', id: 'pos', ko: '포지션' },
  { key: '8', id: 'journal', ko: '일지' },
  { key: '9', id: 'venue', ko: '거래소·검사' },
  { key: '0', id: 'real', ko: '실거래' },
  { key: 'm', id: 'money', ko: '돈 계산' },
];
// owner 2026-11-20 "메뉴항목이 너무 많은데": header shows 1·0·9 in full, the rest as one compact hint; every key still works
export const MAIN_TABS = ['home', 'real', 'venue'];

// every tab, right under the tab line: a full width red bar while any live runner has a STOP file (owner 12-07 "실거래가 중지중이라는것을 바로 보자마자")
export function pauseBanner(ps, now, W) {
  if (!ps?.length) return [];
  const t0 = Math.min(...ps.map((p) => p.at ?? now));
  const since = new Date(t0).toTimeString().slice(0, 5), mins = Math.max(0, Math.round((now - t0) / 60000));
  const dur = mins >= 1440 ? `${Math.floor(mins / 1440)}일 ${Math.floor((mins % 1440) / 60)}시간` : mins >= 60 ? `${Math.floor(mins / 60)}시간 ${mins % 60}분` : `${mins}분`;
  const note = ps.find((p) => p.note)?.note || '';
  const txt = ` ■ 실거래 정지 중 · ${ps.map((p) => p.k).join('·')} · ${since} 부터 (${dur}) · 새 진입 없음 · 재개 = STOP 파일 삭제${note ? ` · ${note}` : ''} `;
  const pad = Math.max(0, W - width(txt));
  return [C.alarm(fit(txt + ' '.repeat(pad), W))];
}

export function header(st, d, W) {
  const main = MAIN_TABS.map((id) => TABS.find((t) => t.id === id));
  const cur = TABS.find((t) => t.id === st.tab);
  const shown = cur && !MAIN_TABS.includes(cur.id) ? [...main, cur] : main;
  const tabs = shown.map((t) => (t.id === st.tab ? C.inv(C.bold(` ${t.key} ${t.ko} `)) : C.dim(` ${t.key} ${t.ko} `))).join(' ') + C.gray(' 2~8·m 더보기');
  const conn = d.err.api ? C.bred(' 8749 끊김 ') : C.green(' 8749 연결 ');
  const auto = st.auto ? C.dim(`자동 ${st.every}s`) : C.yellow('자동 멈춤');
  const left = `${C.bcyan('◆ FC')} ${C.bold('자동거래 추적')}  ${tabs}`;
  const ps = d.paused || [];
  const live = d.paused == null ? C.yellow(' 실거래 ? ') : ps.length ? C.alarm(' 실거래 정지 ') : Array.isArray(d.armed) && !d.armed.length ? C.dim(' 실거래 꺼짐 ') : C.bgreen(' 실거래 켜짐 ');
  const right = `${live} ${conn} ${auto} ${C.dim(new Date(d.now).toTimeString().slice(0, 8))}`;
  const gap = Math.max(1, W - width(left) - width(right));
  return [left + ' '.repeat(gap) + right, ...pauseBanner(ps, d.now, W), C.gray('─'.repeat(W))];
}

export function footer(st, W) {
  const keys = {
    home: '0~9 탭  m 돈 계산  ←→ 탭  r 새로고침  a 자동  q 끝',
    money: '↑↓ jk 스크롤  0~9·m 탭  r 새로고침  a 자동  q 끝',
    board: '↑↓ jk 이동  Enter 상세  f 상태  s 정렬  / 찾기  Esc 닫기  r a q',
    desk: '0~9·m 탭  r 새로고침  a 자동  q 끝',
    ops: '0~9·m 탭  r 새로고침  a 자동  q 끝',
    farm: '0~9·m 탭  r 새로고침  a 자동  q 끝',
    check: '↑↓ jk 스크롤  0~9·m 탭  r 새로고침  a 자동  q 끝',
    pos: '↑↓ jk 스크롤  0~9·m 탭  r 새로고침  a 자동  q 끝',
    journal: '↑↓ jk 스크롤  0~9·m 탭  r 새로고침  a 자동  q 끝  (메모: node scripts/fcjournal.mjs memo <id> "…")',
    real: '↑↓ jk 스크롤  [ ] 거래내역 페이지  0~9·m 탭  r 새로고침  a 자동  q 끝  (같은 화면: 127.0.0.1:8749/live)',
    venue: '↑↓ jk 스크롤  0~9·m 탭  r 새로고침  a 자동  q 끝  (검증 실행: node scripts/venuecheck.mjs, 테스트넷 전용)',
  }[st.tab];
  const msg = st.msg ? C.yellow(st.msg) + '  ' : '';
  return [C.gray('─'.repeat(W)), msg + C.dim(keys)];
}

const box = (title, lines, W) => [C.bcyan('▍') + C.bold(title) + ' ' + C.gray('─'.repeat(Math.max(0, W - width(title) - 2))), ...lines];

// Rounded card (owner 2026-11-20 "조금 미적으로 tui를 더 올려보고"): title in the top border, every line clipped and padded inside.
const padTo = (l, w) => { const c = clip(l, w); return c + ' '.repeat(Math.max(0, w - width(c))); };
export function card(title, lines, W, tone = C.bcyan) {
  const iw = Math.max(4, W - 4), t = title ? ` ${title} ` : '';
  return [
    C.gray('╭─') + tone(t) + C.gray('─'.repeat(Math.max(0, W - 3 - width(t))) + '╮'),
    ...lines.map((l) => C.gray('│ ') + padTo(l, iw) + C.gray(' │')),
    C.gray('╰' + '─'.repeat(Math.max(0, W - 2)) + '╯'),
  ];
}
// KPI tile: label in the border, one big value, one small line under it.
export function tile(label, value, sub, w, tone = (x) => x) {
  return card(label, [tone(C.bold(value)), C.dim(sub || '')], w, C.gray);
}
// Lay blocks side by side (same height), gap columns between them.
export function row(blocks, gap = 1) {
  const h = Math.max(...blocks.map((b) => b.length));
  return Array.from({ length: h }, (_, i) => blocks.map((b) => b[i] ?? ' '.repeat(width(b[0] || ''))).join(' '.repeat(gap)));
}
// Horizontal bar with eighth blocks; red when negative. max = the value that fills w.
const EIGHTH = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
export function bar(x, max, w) {
  if (!Number.isFinite(x) || !(max > 0) || w <= 0) return ' '.repeat(Math.max(0, w));
  const u = Math.min(1, Math.abs(x) / max) * w, full = Math.floor(u), part = EIGHTH[Math.round((u - full) * 8)] || '';
  const b = ('█'.repeat(full) + part).slice(0, w);
  return (x >= 0 ? C.green : C.red)(b) + ' '.repeat(Math.max(0, w - width(b)));
}

// Two blocks side by side when wide enough, stacked otherwise.
function cols(a, b, W, split = 0.5) {
  if (W < 110) return [...a, '', ...b];
  const wa = Math.floor(W * split) - 2, wb = W - wa - 3;
  const n = Math.max(a.length, b.length), out = [];
  for (let i = 0; i < n; i++) out.push(clipPad(a[i] ?? '', wa) + C.gray(' │ ') + clip(b[i] ?? '', wb));
  return out;
}
const clipPad = (s, w) => { const c = clip(s, w); return c + ' '.repeat(Math.max(0, w - width(c))); };

// ── derived facts shared by tabs

export function jobRows(jobs) {
  return (jobs || []).map((j) => {
    const bad = j.resident ? !j.pid : j.exit != null && j.exit !== 0;
    return { ...j, bad, state: j.loaded === false ? '미로드' : j.resident ? (j.pid ? `상주 ${j.pid}` : '죽음') : j.pid ? `실행 중 ${j.pid}` : `대기 (마지막 종료 ${j.exit ?? '·'})` };
  });
}
export function watchRows(d) {
  return d.health?.watch?.checks || [];
}
export function boardSort(rows, st) {
  const order = { real: 0, promising: 1, watching: 2, rejected: 3 };
  let r = rows.filter((x) => st.filter === 'all' || x.status === st.filter);
  if (st.q) { const q = st.q.toLowerCase(); r = r.filter((x) => `${x.area} ${x.name} ${x.why || ''}`.toLowerCase().includes(q)); }
  const by = {
    status: (a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.net_bps ?? -1e9) - (a.net_bps ?? -1e9),
    net: (a, b) => (b.net_bps ?? -1e9) - (a.net_bps ?? -1e9),
    n: (a, b) => (b.n ?? 0) - (a.n ?? 0),
    fwd: (a, b) => (b.fwd_n ?? 0) - (a.fwd_n ?? 0) || (b.net_bps ?? -1e9) - (a.net_bps ?? -1e9),
  }[st.sort] || (() => 0);
  return r.slice().sort(by);
}

// ── tabs

// 기회 판정 (lib/fcopp/chance.mjs, 8749 /chance 와 같은 계산): 지난 48시간 칸 한 줄 + 24h·전체 숫자
const CH_MARK = { yes: (x) => C.bgreen(x), no: (x) => C.red(x), wait: (x) => C.dim(x), none: (x) => C.gray(x) };
export function chanceBox(c, W, m = null) {
  const w = c.windows[0], a = c.windows.at(-1), f = w.follow, fa = a.follow;
  const n = Math.max(8, Math.min(48, W - 14));
  const cells = [...(c.rows || [])].slice(0, n).reverse().map((r) => (CH_MARK[r.verdict] || ((x) => x))(r.verdict === 'yes' ? '█' : r.verdict === 'no' ? '▁' : r.verdict === 'wait' ? '·' : ' ')).join('');
  const best = (c.rows || []).find((r) => r.best && r.best.ok);
  return box(`기회 판정 · 자동 쌍 · ${c.line}`, [
    `${C.dim(fit(`${Math.min(n, (c.rows || []).length)}시간`, 9))} ${cells}  ${C.dim('█ 있었음 ▁ 없었음 · 판정 중')}`,
    `24h  신호 ${f.ok}/${f.n} 이익 (${f.ok_pct == null ? '·' : f.ok_pct + '%'}) · 최고점 중앙 ${sgn(f.best_med_bps, 1)}bp · 봇 10 ${w.book.n}건 ${sgn(w.book.mean_bps, 1)}bp`,
    `전체 신호 ${fa.ok}/${fa.n} 이익 · 24h 끝 평균 ${sgn(fa.end_mean_bps, 1)}bp${best ? ` · 최근 이익 ${best.best.key} ${sgn(best.best.best_bps, 1)}bp @${best.best.best_h}h` : ''}`,
  ].map((l) => fit(l, W - 4)), W);
}
// 첫 화면 맨 위: 쉬운 말로 지금 상태 (owner 2026-11-20 "tui 볼수있는게 좀 애매하고 지금 상태가 너무 구림")
const AUTO_PAIR = /(extended|lighter|hyperliquid)>(extended|lighter|hyperliquid)/;
const shortName = (n) => String(n ?? '').replace(/^price_gap\|clean\|ge10\|venue=/, '가격차 ');
const nextCand = (b) => (b.rows || []).filter((r) => r.status === 'promising' && AUTO_PAIR.test(r.name)).sort((a, c) => (a.eta?.days ?? 99) - (c.eta?.days ?? 99))[0];
const quickOf = (d) => { const q = d.chanceM?.quick, vs = q?.variants || []; return { q, vs, main: vs.find((x) => x.id === q?.main), aggr: vs.find((x) => x.id === q?.aggr_main) }; };

// four tiles across the top (owner 2026-11-21 개편): real money first. 잔고 · 방향 실거래 · 쌍 실거래 · 운영.
// The paper rates and the next candidate moved to the m 돈 계산 tab.
export function kpiTiles(d, W) {
  const real = d.real, rp = d.trips?.pnl?.strategy || {}, rt = d.trips?.pnl?.today || {}, ra = d.trips?.pnl?.arb || {};
  const badC = watchRows(d).filter((c) => !c.ok).length, badJ = jobRows(d.jobs).filter((j) => j.bad).length;
  const on = real?.exec?.mode === 'live' && !real?.exec?.stopped;
  const dirMode = d.dir?.eff?.mode, dirOk = dirMode === 'live' && d.dir?.mode?.mode === 'live';
  const tiles = [
    ['잔고', '$' + num(real?.equity_usd, 2) + unk(real), `쌍 주문기 ${on ? '켜짐' : real?.exec?.mode || '·'} · 방향 ${dirOk ? '실거래' : dirMode || '·'}`, (x) => x],
    // fc-plan item 2: every real profit number on screen comes from realPnl (lib/fcreal/fills.mjs) over the one ledger
    ['전략 실거래', `${num(rp.n ?? 0)}건 · ${sgn(rp.net_usd ?? 0, 2, '$')}`, `승률 ${rp.win_pct == null ? '없음' : num(rp.win_pct) + '%'} · 오늘 ${sgn(rt.net_usd ?? 0, 2, '$')} ${num(rt.n ?? 0)}건`, (x) => pn(rp.net_usd, x)],
    ['쌍 실거래', `${num(ra.n ?? 0)}건 · ${sgn(ra.net_usd ?? 0, 2, '$')}`, `검증 통과 ${num(d.board?.counts?.all?.real ?? 0)}개 · 유망 ${num(d.board?.counts?.all?.promising)} · 열림 ${num(real?.strategy?.open?.length ?? 0)}`, (x) => pn(ra.net_usd, x)],
    ['운영', badC || badJ ? `경보 ${badC + badJ}` : '정상', `감시 ${watchRows(d).length} · 잡 ${jobRows(d.jobs).length}`, badC || badJ ? C.bred : C.bgreen],
  ];
  const n = W >= 100 ? 4 : 2, tw = Math.floor((W - (n - 1)) / n);
  const blocks = tiles.map(([l, v, sub, tone]) => tile(l, v, sub, tw, tone));
  return n === 4 ? row(blocks) : [...row(blocks.slice(0, 2)), ...row(blocks.slice(2))];
}

// ── 방향 실거래 (lib/fcopp/direxec.mjs). 파일과 lab.db 만 읽고 HL 은 부르지 않는다 (지금 가격 없음 = 고점·손절 거리만).
export const sideKo = (s) => (Number(s) === 1 ? '롱' : Number(s) === -1 ? '숏' : '·');
const hrs = (h) => (h == null || !Number.isFinite(h) ? '·' : h < 1 ? `${Math.max(0, Math.round(h * 60))}분` : `${num(h, h < 10 ? 1 : 0)}h`);
const whyKo = (w) => String(w || '').replace(/mean (\S+) <= 0/g, '평균 $1 손실').replace(/ex top(\d) (\S+) <= 0/g, '상위$1 빼면 $2').replace(/last (\d+) (\S+) <= 0/g, '최근$1 $2').replace(/n (\d+)\/(\d+)/g, '건수 $1/$2');

// per coin with a signal or a position: what the hourly dir2 step does with it (same order of checks as planDir)
export function dirSignals(dir, now = Date.now()) {
  const fam = dir?.fam, maxH = dir?.lim?.max_age_h ?? 12, book = dir?.book || {};
  if (!fam) return [];
  return [...new Set([...Object.keys(fam.signals || {}), ...Object.keys(book.open || {})])].map((coin) => {
    const s = fam.signals?.[coin] || {}, pos = book.open?.[coin];
    const age = s.ts_in ? (now / 1000 - s.ts_in) / 3600 : null;
    const on = s.side ? (fam.sides ? !!fam.sides[s.side]?.on : !!fam.on) : false;
    let act, tone;
    if (pos) { act = `보유 중 ${sideKo(pos.side)}`; tone = 'hold'; }
    else if (!s.side) { act = '신호 없음'; tone = 'none'; }
    else if (!on) { act = `${sideKo(s.side)} 쪽 꺼짐, 안 들어감`; tone = 'off'; }
    else if (book.used?.[coin] != null && book.used[coin] === s.ts_in) { act = '이미 쓴 신호'; tone = 'off'; }
    else if (age > maxH) { act = `놓침 (창 ${maxH}h 지남)`; tone = 'miss'; }
    else { act = `다음 정각 진입 (${hrs(maxH - age)} 남음)`; tone = 'go'; }
    return { coin, side: s.side || 0, age, entry: s.entry, on, act, tone, pos };
  });
}

// one sentence, conclusion first: can real money go in, what is held, what the next run will do
export function verdictLine(d) {
  const dir = d.dir;
  if (!dir) return C.dim(d.err?.dir ? `방향 실거래 읽지 못함: ${d.err.dir}` : '방향 실거래 정보 없음');
  const m = dir.mode || {}, eff = dir.eff || {}, parts = [];
  if (m.mode === 'off') parts.push(C.yellow(`방향 실거래 꺼짐${m.stopped ? ' (STOP 파일)' : ''}`));
  else if (eff.held) parts.push(C.yellow('실거래 보류, dry 로 돌림 (엔진 재시작 필요)'));
  else parts.push(m.mode === 'live' ? C.bgreen('실제 돈') : C.cyan(m.mode));
  const sides = dir.fam?.sides;
  if (sides) { const on = [-1, 1].filter((x) => sides[x]?.on).map(sideKo); parts.push(on.length ? `${on.join('·')} 승격됨` : C.yellow('롱·숏 승격 0')); }
  else if (dir.famErr) parts.push(C.yellow(`게이트 읽지 못함`));
  const open = Object.values(dir.book?.open || {});
  parts.push(open.length ? C.bold(`포지션 ${open.length}개 ${open.map((p) => `${p.coin} ${sideKo(p.side)}`).join(', ')}`) : '포지션 없음');
  const sig = dirSignals(dir, d.now);
  const go = sig.filter((x) => x.tone === 'go'), miss = sig.filter((x) => x.tone === 'miss');
  if (go.length) parts.push(C.bgreen(`${go.map((x) => `${x.coin} ${sideKo(x.side)}`).join(', ')} 다음 정각 진입`));
  else if (miss.length) parts.push(C.dim(`${miss.map((x) => `${x.coin} ${sideKo(x.side)} ${hrs(x.age)} 지나 놓침`).join(', ')} (창 ${dir.lim?.max_age_h ?? 12}h)`));
  else if (!open.length) parts.push(C.dim(dir.cells?.some((c) => c.live) ? '승격 전략 신호 기다리는 중' : `승격 전략 0개, 페이퍼 ${dir.cells?.length ?? 0}개 검증 중`));
  return parts.join(C.gray(' · '));
}

export function dirBox(d, W) {
  const dir = d.dir;
  if (!dir) return card('방향 실거래', [C.dim(d.err?.dir ? `읽지 못함: ${d.err.dir}` : '정보 없음')], W, C.gray);
  const fam = dir.fam, lim = dir.lim || {}, L = [], SG = dir.sideGate || { window_d: 14, n: 15, t: 2 };
  const iw = W - 4;
  const cells = dir.cells || [];
  if (cells.length) {
    L.push(C.dim(`${fit('상태', 8)} ${fit('전략 (자동 승격·강등)', 30)} ${fit('OOS', 5, 'right')} ${fit('평균', 8, 'right')} ${fit('t', 5, 'right')} ${fit('전진', 4, 'right')} ${fit('열림', 4, 'right')}  다음 진입 조건`));
    for (const c of cells) {
      const tag = c.live ? C.bgreen(fit('● 승격', 8)) : c.validated ? C.yellow(fit('◐ 휴식', 8)) : C.gray(fit('○ 검증중', 8));
      L.push(`${tag} ${fit(c.id, 30)} ${fit(num(c.oos?.n), 5, 'right')} ${pn(c.oos?.avg_bps, fit(sgn(c.oos?.avg_bps, 1) + 'bp', 8, 'right'))} ${fit(c.oos?.t == null ? '·' : num(c.oos.t, 2), 5, 'right')} ${fit(num(c.fwd_n ?? 0), 4, 'right')} ${fit(num(c.open?.length ?? 0), 4, 'right')}  ${C.dim(c.live ? '신호 뜨면 바로 진입' : c.why || '·')}`);
    }
    L.push(C.dim(fit('승격 = OOS 30건+·t 2+·상위3 빼도 양수 그리고 최근 14일 마지막 8건 합 양수. 하나라도 깨지면 강등, 보유는 청산. 매시 다시 판정.', iw)));
    if (!cells.some((c) => c.side === -1)) L.push(C.dim(fit('숏 후보 0: 과거 구간(2023~25.10)에서 이익 낸 숏 설정이 없어 등록 안 됨', iw)));
  } else L.push(C.yellow(`전략 판정 읽지 못함: ${dir.famErr || '·'}`));
  L.push(...scalpLines(dir.scalp, d.now, iw));
  if (fam?.coins?.length) L.push(C.dim(fit(`종목 ${fam.coins.length}개 (HL 거래대금 상위): ${fam.coins.join(' ')}${dir.maxOpen ? ` · 동시 보유 최대 ${dir.maxOpen}` : ''}`, iw)));
  const sig = dirSignals(dir, d.now);
  if (sig.length) {
    L.push('');
    L.push(C.dim(`${fit('코인', 6)} ${fit('신호', 4)} ${fit('나이', 6, 'right')} ${fit('신호가', 10, 'right')}  매시 정각 실행`));
    const TONE = { go: C.bgreen, hold: C.bold, miss: C.yellow, off: C.gray, none: C.gray };
    for (const x of sig) L.push(`${fit(x.coin, 6)} ${fit(sideKo(x.side), 4)} ${fit(hrs(x.age), 6, 'right')} ${fit(x.entry ? num(x.entry, x.entry < 10 ? 4 : 0) : '·', 10, 'right')}  ${(TONE[x.tone] || ((y) => y))(x.act)}`);
  }
  const open = Object.values(dir.book?.open || {});
  L.push('');
  const lv = liveOf(dir, d.now);
  if (open.length && lv) {
    L.push(C.dim(`${fit('보유', 5)} ${fit('방향', 4)} ${fit('진입가', 10, 'right')} ${fit('지금', 10, 'right')} ${fit('손익', 8, 'right')} ${fit('$', 8, 'right')} ${fit('고점', 7, 'right')}  가장 가까운 청산 · 손절 · 셀 스톱 · 트레일 · 남은 시간`));
    for (const v of lv.positions) {
      const dp = v.px < 10 ? 4 : v.px < 1000 ? 2 : 0;
      const ne = v.near ? `${v.near.what}까지 ${num(v.near.room_bps, 0)}bp` : '·';
      const tr = v.trail?.on ? C.green(`트레일 ${sgn(v.trail.exit_bps, 0)}bp 청산`) : `트레일까지 +${num(v.trail?.to_arm_bps ?? 0, 0)}bp`;
      L.push(`${fit(v.coin, 5)} ${fit(sideKo(v.side), 4)} ${fit(num(v.px, dp), 10, 'right')} ${fit(v.mid ? num(v.mid, dp) : '·', 10, 'right')} ${pn(v.pnl_bps, fit(sgn(v.pnl_bps, 0) + 'bp', 8, 'right'))} ${pn(v.pnl_usd, fit(sgn(v.pnl_usd ?? 0, 2, '$'), 8, 'right'))} ${fit(sgn(v.peak_bps || 0, 0) + 'bp', 7, 'right')}  ${C.bold(ne)} ${C.dim(`· 손절 ${num(v.stop.room_bps, 0)}bp${v.cell_stop ? ` · 셀 스톱 ${num(v.cell_stop.px, dp)} ${num(v.cell_stop.room_bps, 0)}bp` : ''} · ${tr} · ${v.time ? `시간 ${hrs(v.time.left_h)}` : '시간 없음'}`)}`);
      L.push(C.dim(fit(`      ${flowText(v.flow)} · 가격 1분 ${pctTxt(v.chg_60s)} 5분 ${pctTxt(v.chg_5m)} 15분 ${pctTxt(v.chg_15m)}`, iw)));
    }
  } else if (open.length) {
    L.push(C.dim(`${fit('보유', 4)} ${fit('방향', 4)} ${fit('진입가', 10, 'right')} ${fit('보유', 6, 'right')} ${fit('고점', 7, 'right')}  청산 규칙`));
    for (const p of open) {
      const armed = (p.peak_bps || 0) >= (lim.trail_act_bps ?? 400);
      L.push(`${fit(p.coin, 4)} ${fit(sideKo(p.side), 4)} ${fit(num(p.px, p.px < 10 ? 4 : 0), 10, 'right')} ${fit(hrs((d.now - p.at) / 3600e3), 6, 'right')} ${pn(p.peak_bps, fit(sgn(p.peak_bps || 0, 0) + 'bp', 7, 'right'))}  ${C.dim(`손절 -${lim.stop_bps}bp · ${armed ? C.green(`트레일 켜짐, 고점에서 ${lim.trail_bps}bp 내주면 청산`) : `고점 +${lim.trail_act_bps}bp 넘으면 트레일`} · 신호 끝나면 청산`)}`);
    }
  } else L.push(C.dim('보유 포지션 없음'));
  const ds = dir.stats || {}, day = dir.book?.days?.[new Date(d.now).toISOString().slice(0, 10)];
  // dir2 writes state.json every run; dir_exec.jsonl only when something happened
  const lastStep = dir.famAt ? { at: dir.famAt } : [...(dir.steps || [])].reverse().find((x) => x.kind === 'step');
  const sp = d.trips?.pnl?.scalp || {}, st2 = d.trips?.pnl?.today || {};
  L.push(`${C.dim('실거래 누적 (체결 장부)')} ${num(sp.n ?? 0)}건 청산 · 승률 ${sp.win_pct == null ? '없음' : num(sp.win_pct) + '%'} · ${pn(sp.net_usd, sgn(sp.net_usd ?? 0, 2, '$'))} · 순 ${sp.net_bps == null ? '없음' : sgn(sp.net_bps, 1) + 'bp'} · 수수료 $${num(sp.fees_usd ?? 0, 2)}   ${C.dim('오늘 전략')} ${pn(st2.net_usd, sgn(st2.net_usd ?? 0, 2, '$'))} ${num(st2.n ?? 0)}건 ${C.dim(`(하루 손실 한도 ${num((lim.max_day_loss_pct ?? 0) * 100)}%)`)}`);
  L.push(C.dim(fit(`한 번 $${lim.min_usd}~${lim.max_usd} 1x · 신호 ${lim.max_age_h}h 안에만 진입 · 마지막 실행 ${lastStep ? ago(lastStep.at, d.now) : '·'} · 청산 감시 1초 (HL 스트림) · 진입 판단 1분 · 손매매 없음`, iw)));
  L.push(streamLine(dir, d.now, iw));
  L.push(guardLine(dir, d.now, iw));
  const title = `방향 자동매매 · dir2 추세 1h · 롱·숏 · ${lim.venue || 'hyperliquid'}`;
  return card(title, L, W, dir.mode?.mode === 'live' && !dir.eff?.held ? C.bgreen : C.yellow);
}

// dirwatch live.json (2 s snapshot) when fresh, else null (the rows fall back to the book only)
export function liveOf(dir, now, maxAge = 15_000) {
  const lv = dir?.live;
  return lv && now - lv.at < maxAge && Array.isArray(lv.positions) && lv.positions.length ? lv : null;
}
const pctTxt = (x) => (x == null ? '·' : `${x > 0 ? '+' : ''}${x.toFixed(2)}%`);
const usdK = (x) => `${x < 0 ? '-' : ''}$${Math.abs(x) >= 1e6 ? (Math.abs(x) / 1e6).toFixed(1) + 'M' : Math.round(Math.abs(x) / 1e3) + 'K'}`;
// taker flow of one coin: net and buy share over 60 s and 5 m, large prints
export function flowText(f) {
  if (!f) return '체결 흐름 없음';
  const one = (w, k) => (w?.n ? `${k} ${w.net_usd < 0 ? '순매도' : '순매수'} ${usdK(Math.abs(w.net_usd))} (매수 ${Math.round((w.buy_share ?? 0) * 100)}%, ${w.n}건${w.big ? `, 큰 체결 ${w.big}건 중 매수 ${w.big_buy}` : ''})` : `${k} 체결 없음`);
  return `${one(f.s60, '1분')} · ${one(f.s300, '5분')}`;
}
// stream health + BTC tape for the box foot
export function streamLine(dir, now, iw = 200) {
  const lv = dir?.live;
  if (!lv) return C.dim(fit('실시간 감시: live.json 없음 (dirwatch 가 2초마다 씀)', iw));
  if (now - lv.at > 15_000) return C.yellow(fit(`실시간 감시 멈춤: 마지막 ${ago(lv.at, now)}`, iw));
  const s = lv.stream || {};
  const head = s.up && s.mids_age_ms != null && s.mids_age_ms < 30_000 ? C.green(`● HL 스트림 연결${s.btc_px_age_ms != null ? ` (BTC 가격 ${(s.btc_px_age_ms / 1000).toFixed(1)}초 전)` : ''}`) : C.yellow('● HL 스트림 끊김, 1분 REST 로 감시');
  const b = lv.btc || {};
  return fit(`${head} ${C.dim(`BTC ${b.mid ? num(b.mid, 0) : '·'} · 1분 ${pctTxt(b.chg_60s)} 5분 ${pctTxt(b.chg_5m)} 15분 고점 대비 ${pctTxt(b.drop_15m)} · ${flowText(b.flow)}${s.reconnects ? ` · 재연결 ${s.reconnects}` : ''}`)}`, iw);
}

// scalp family (fcscalp state.json, every minute): collector health, live cells, the best cells by forward events
export function scalpLines(sc, now = Date.now(), iw = 200) {
  if (!sc) return [C.dim(fit('단타 64칸: scalp/state.json 없음 (com.perpdexlab.fcscalp)', iw))];
  const age = Math.round(((now || Date.now()) - (sc.at || 0)) / 1000);
  const ok = sc.ws_up && age < 180;
  const live = sc.live || [];
  const head = `${ok ? C.green('● 단타 수집') : C.bred('● 단타 수집 멈춤')} 10초봉 ${num(sc.counts?.bars ?? 0)}회 · 페이퍼 열림 ${num(sc.paper_open ?? 0)} · 14일 청산 ${num(sc.trades_window ?? 0)}건 · 승격 ${live.length ? C.bgreen(live.length + '칸') : '0칸'} · ${num(sc.rss_mb)}MB · 디스크 ${sc.disk_mb ?? '·'}MB${age >= 180 ? ` · ${age}초 전` : ''}`;
  const L = ['', fit(head, iw)];
  const bp = (x) => (x == null ? '·' : sgn(x, 1) + 'bp');
  const on = new Set(live);
  for (const c of (sc.cells || []).slice(0, 3)) L.push(C.dim(fit(`  ${on.has(c.id) ? '●' : '○'} ${c.id.replace(/^scalp /, '')} A ${c.n_ev}/${sc.gate?.n ?? 30} ${bp(c.avg_bps)} t ${c.t ?? '·'}${c.c ? ` · C ${c.c.n_ev}건 ${bp(c.c.avg_bps)} t ${c.c.t ?? '·'} · B ${c.b.live ? '통과' : `${c.b.span_d ?? 0}일`}` : ''}${c.fast_ev ? ` · 급락 중 ${c.fast_ev}건 ${bp(c.fast_avg_bps)}` : ''}`, iw)));
  const reg = sc.regime === 'slow' ? '7일 가드만 켜짐: C 기준 통과 칸만 실거래' : sc.regime === 'blocked' ? '급락 가드 켜짐: 실거래 진입 없음, 페이퍼는 계속' : null;
  if (sc.guard?.why && reg) L.push(C.yellow(fit(`  ${reg} (${sc.guard.why.replace(/^crash guard: /, '')})`, iw)));
  else if (sc.guard?.why) L.push(C.yellow(fit(`  폭락 가드 켜짐: 실거래 진입 없음, 페이퍼는 계속 쌓고 게이트에서 뺌 (${sc.guard.why.replace(/^crash guard: /, '')})`, iw)));
  return L;
}

// crash guard (dir2 state.crash from the hourly run + the cooldown file dirwatch writes): new entries off, exits unchanged
export function guardLine(dir, now, iw = 200) {
  const lim = dir.lim || {}, cr = dir.crash;
  const wins = [...(lim.crash_fast || []).map((w) => `${w.win_m ? w.win_m + '분' : w.win_h + '시간'} ${w.ret * 100}%`), `${lim.crash_win_h}시간 ${(lim.crash_btc_ret ?? 0) * 100}%`].join(' · ');
  const cool = dir.coolUntil > now ? `식힘 ${new Date(dir.coolUntil).toISOString().slice(11, 16)}Z 까지` : null;
  const coins = Object.values(cr?.coins || {});
  const on = cr?.on || !!cool;
  const head = on ? C.bred(`● 폭락 가드 켜짐, 새 진입 없음`) : C.green('● 폭락 가드 꺼짐');
  const what = [(cr?.hits || []).map((h) => `BTC ${h.win} ${sgn(h.r * 100, 1)}%`).join(', '), cool, coins.length ? `코인 막힘 ${coins.join(', ')}` : null].filter(Boolean).join(' · ');
  return fit(`${head} ${what} ${C.dim(`(BTC ${wins} · 코인 1시간 ${(lim.crash_coin_1h ?? 0) * 100}% · 청산은 그대로)`)}`, iw);
}

export function nowBox(d, W) {
  const b = d.board || {}, cnt = b.counts?.all || {}, real = d.real;
  const t = d.trips?.pnl?.strategy || {};
  const checks = watchRows(d), jobs = jobRows(d.jobs);
  const badC = checks.filter((c) => !c.ok).length, badJ = jobs.filter((j) => j.bad).length;
  const next = nextCand(b);
  const k = (x) => C.dim(fit(x, 9));
  const on = real?.exec?.mode === 'live' && !real?.exec?.stopped;
  return card('지금 상태', [
    `${k('실제 돈')} 잔고 ${C.bold('$' + num(real?.equity_usd, 2))}${unk(real)} · 실거래 ${C.bold(num(t.n ?? 0) + '건')} · 순 ${pn(t.net_usd, sgn(t.net_usd ?? 0, 2, '$'))} · 주문기 ${on ? C.green('● 켜짐') : C.yellow(real?.exec?.mode || '·')} ${C.dim('(검증 통과한 신호에만 주문)')}`,
    `${k('왜 0건')} ${!cnt.real ? `검증 통과 전략 ${C.bold('0개')}. 유망 ${num(cnt.promising)}개는 페이퍼로 검증 중이라 실제 돈은 안 넣음` : `검증 통과 ${num(cnt.real)}개, 신호 대기`}`,
    `${k('다음 후보')} ${next ? `${shortName(next.name)} · ${next.eta?.line || '·'} · ${C.green('주문기 있음')}` : C.dim('주문기로 바로 넣을 수 있는 유망 후보 없음')}`,
    `${k('운영')} ${badC ? C.bred(`● 감시 경보 ${badC}`) : C.green(`● 감시 ${checks.length} 정상`)}  ${badJ ? C.bred(`● 잡 이상 ${badJ}`) : C.green(`● 잡 ${jobs.length} 정상`)}`,
  ], W);
}

// 돈 계산: 하루 이익 = 한쪽 자본 x 자본 대비 하루 bp. 거래 수가 아니라 자본 x bp 가 크기를 정한다 (lib/fcopp/quickbook.mjs capitalRate).
// quick-2 공격형 줄(집중 topN·48시간 보유·쌍 거르기)과 손절 대조군을 같은 표에. 최악 = 닫힌 것 + 열린 평가 기준 최대 낙폭 (칸 대비 bp).
export function moneyBox(d, W) {
  const side = Number(d.real?.equity_usd) / 2;
  const { q, vs, main } = quickOf(d);
  const usd = (bp, lev) => (Number.isFinite(side) && Number.isFinite(bp) ? sgn((side * lev * bp) / 1e4, 2, '$') : '·');
  // quick-3: 단계가 있으면 단계 순서(안정→균형→공격→초공→넓게→대조), 없으면 기본 + 공격형 (quick-2 이전 파일)
  const TORD = ['stable', 'balanced', 'aggr', 'xaggr', 'wide', 'points', 'api', 'control'];
  const tiered = vs.filter((x) => x.tier && TORD.includes(x.tier)).sort((a, c) => TORD.indexOf(a.tier) - TORD.indexOf(c.tier));
  const list = tiered.length ? tiered : [main, ...vs.filter((x) => x.aggr)].filter(Boolean);
  const mixes = q?.mixes || [];
  if (!vs.some((x) => x.aggr)) { const best = vs.filter((x) => x.recheck && Number.isFinite(x.day_bps)).sort((a, c) => c.day_bps - a.day_bps)[0]; if (best && best !== main) list.push(best); }
  const max = Math.max(1, ...[...list, ...mixes].map((v) => Math.abs(v.day_bps || 0)));
  // wide: bar + 3x columns; narrow (< 100 inner): drop them so nothing clips
  const iw = W - 4, wide = iw >= 100, bw = wide ? Math.max(6, Math.min(18, iw - 96)) : 0;
  const nw = Math.max(16, iw - 6 - 7 - 12 - 10 - 10 - 11 - (wide ? bw + 1 + 10 : 0));
  const TL = { stable: C.cyan('안정'), balanced: C.blue('균형'), aggr: C.magenta('공격'), xaggr: C.bmagenta('초공'), wide: C.yellow('넓게'), points: C.green('포인'), api: C.bold('자동'), control: C.gray('대조') };
  const kind = (v) => (v.tier && TL[v.tier]) || (v.control ? C.gray('대조') : v.aggr ? C.magenta('공격') : C.cyan('기본'));
  const cells = (k, name, slot, day, b, x1, x3, worst, per) => [k, fit(name, nw), slot, day, ...(wide ? [b] : []), x1, ...(wide ? [x3] : []), worst, per].join(' ');
  const L = [C.dim(cells(fit('', 4), '방식', fit('칸', 6, 'right'), fit('자본당 하루', 11, 'right'), fit('', bw), fit('1x $/일', 9, 'right'), fit('3x $/일', 9, 'right'), fit('최악', 9, 'right'), fit('포지션당', 10, 'right')))];
  for (const v of list) {
    const slots = v.slots || v.avg_conc;
    const tag = v.id === q?.aggr_main ? C.bmagenta('★') : ' ';
    L.push(cells(kind(v) + tag, v.id, fit(v.slots ? `${v.slots}칸` : num(v.avg_conc, 1), 6, 'right'),
      pn(v.day_bps, fit(Number.isFinite(v.day_bps) ? sgn(v.day_bps, 1) + 'bp' : '·', 11, 'right')), bar(v.day_bps, max, bw),
      pn(v.day_bps, fit(usd(v.day_bps, 1), 9, 'right')), pn(v.day_bps, fit(usd(v.day_bps, 3), 9, 'right')),
      pn(v.worst_bps, fit(Number.isFinite(v.worst_bps) ? sgn(v.worst_bps, 0) + 'bp' : '·', 9, 'right')), fit(slots ? '$' + num(side / slots, 1) : '·', 10, 'right')));
  }
  if (mixes.length) {
    L.push(C.dim(fit(`복합 · 자본을 단계별로 나눠 같이 돌림 (비율 %)${q?.mix_main ? ' · ◆ 기본 복합' : ''}`, iw)));
    for (const m of mixes) {
      const tag = m.id === q?.mix_main ? C.bgreen('◆') : ' ';
      L.push(cells(C.green('복합') + tag, `${m.name} ${Object.values(m.w || {}).join('·')}`, fit('·', 6, 'right'),
        pn(m.day_bps, fit(Number.isFinite(m.day_bps) ? sgn(m.day_bps, 1) + 'bp' : '·', 11, 'right')), bar(m.day_bps, max, bw),
        pn(m.day_bps, fit(usd(m.day_bps, 1), 9, 'right')), pn(m.day_bps, fit(usd(m.day_bps, 3), 9, 'right')),
        pn(m.worst_bps, fit(Number.isFinite(m.worst_bps) ? sgn(m.worst_bps, 0) + 'bp' : '·', 9, 'right')), fit('·', 10, 'right')));
    }
  }
  const bk = d.chance?.windows?.at(-1)?.book;
  L.push(`${C.cyan('자동')}  ${fit('extended>lighter (봇 10)', nw)} ${fit('·', 6, 'right')} ${C.gray(fit(bk?.n != null ? `${bk.n}건` : '·', 11, 'right'))} ${C.dim(fit('표본 부족 · 재생 예측 +4bp/건', iw - nw - 25))}`);
  L.push('');
  const fw = q?.fwd_from ? `공격형은 ${String(q.fwd_from).slice(5, 16).replace('T', ' ')} UTC 뒤 ${num(q.fwd_hours ?? 0)}시간만으로 판정` : '';
  L.push(C.dim(`${q?.hours ?? '·'}h 표본(규칙을 본 뒤 고름) · 수수료 뺀 값, 펀딩 빠짐 · ★ 공격형 대표`));
  L.push(C.dim('열린 포지션은 지금 평가로 넣음 · 최악 = 칸 대비 최대 낙폭'));
  if (fw) L.push(C.dim(`${fw} · 전진 ${num(q?.variants?.find((x) => x.id === q.aggr_main)?.fwd?.n ?? 0)}건`));
  L.push(C.dim('칸이 적을수록 포지션당 돈이 커지고(최소 주문 통과) 한 칸 낙폭도 커진다.'));
  if (list.some((v) => v.control)) L.push(C.dim('손절(대조)은 가격차가 되돌아오기 전에 손실을 확정해 오히려 나빴다.'));
  if (list.some((v) => v.tier === 'wide')) L.push(C.dim('넓게 = 익절 20~30·손절 100~200bp. 익절을 올리면 덜 닫히고, 넓은 손절은 꼬리를 자르되 이익도 깎는다.'));
  if (list.some((v) => v.tier === 'points')) L.push(C.dim('포인 = Variational 쌍만(포인트 도는 곳), 주문 API 없어 수동 체결이라 참고용.'));
  if (list.some((v) => v.tier === 'api')) L.push(C.dim('자동 = 두 다리 모두 주문기 있는 곳(extended·lighter·hyperliquid). 지금 바로 자동으로 넣을 수 있는 몫.'));
  // 복리 (owner 2026-11-20 "잔고가 늘면 진입금액을 조금씩 올려서"): 같은 하루 bp 를 매일 잔고에 다시 얹으면 30일 뒤 차이
  const mm = mixes.find((m) => m.id === q?.mix_main);
  if (mm && Number.isFinite(mm.day_bps) && Number.isFinite(side)) {
    // 하루 이율 r 을 연 APR 로 바꿔 lib/fmt.mjs 한 공식으로: 고정 금액 = APR 단리, 매일 다시 얹기 = 하루 복리 APY
    const r = mm.day_bps / 2 / 1e4;
    const fixed = (lev) => FMT.earn(100, r * lev * 365 * 100, 30, 'apr'), comp = (lev) => FMT.earn(100, FMT.apyOf(r * lev * 365 * 100, 24), 30);
    L.push(C.dim(fit(`복리 30일 (${mm.name}, 1x, 잔고 대비) 고정 금액 ${sgn(fixed(1), 1)}% · 매일 다시 얹기 ${sgn(comp(1), 1)}% · 3x 면 ${sgn(fixed(3), 1)}% / ${sgn(comp(3), 1)}%`, iw)));
  }
  if (mixes.length) L.push(C.dim('복합은 같은 신호를 여러 칸이 같이 잡아 분산 효과가 작다. 최악 = 합친 경로의 낙폭.'));
  return card(`돈 계산 · 하루 이익 = 한쪽 자본 $${num(side, 0)} × 자본 대비 하루 bp`, L, W, C.bgreen);
}

// 거래소별 잔고와 읽는 주기 (lib/fcopp/balances.mjs, 제안값). 잔고가 있는 곳부터.
export function balanceBox(d, W) {
  const v = d.real?.venues;
  if (!v || !Object.keys(v).length) return [];
  const p = balancePlan(v);
  const stL = { open: '포지션', exec: '주문', funded: '입금됨', idle: '빈·막힘' }, stC = { open: C.green, idle: C.dim };
  const srcL = { watch: '감시', mainnet_check: '검사', scan: '스캔', engine: '엔진' };
  const vu = (x) => (x > 0 ? '$' + num(x, 0) : '·');
  const head = C.dim(`${fit('거래소', 11)} ${fit('잔고', 10, 'right')} ${fit('오늘 거래량', 11, 'right')} ${fit('7일', 9, 'right')} ${fit('나이', 7, 'right')} ${fit('읽은 곳', 8)} ${fit('상태', 7)} ${fit('주기', 4, 'right')} ${fit('다음', 6)}`);
  const hm = (iso) => { const t = new Date(iso); return isNaN(t) ? '·' : t.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }); };
  const rows = p.rows.map((r) => `${fit(r.venue, 11)} ${fit(r.equity == null ? '·' : '$' + num(r.equity, 2), 10, 'right')} ${fit(vu(v[r.venue]?.vol?.today_usd), 11, 'right')} ${fit(vu(v[r.venue]?.vol?.d7_usd), 9, 'right')} ${fit(r.age_h == null ? '·' : num(r.age_h, 1) + 'h', 7, 'right')} ${fit(srcL[r.src] || '·', 8)} ${(stC[r.state] || ((x) => x))(fit(stL[r.state] || '', 7))} ${fit(r.cadence_h + 'h', 4, 'right')} ${r.at == null && r.equity == null ? C.dim('읽은 적 없음') : r.due ? C.yellow('지금') : fit(hm(r.next_at), 6)}`);
  return box(`거래소 잔고 합 $${num(p.total_usd, 2)} · 잔고 있는 곳 ${p.funded}/${p.rows.length} · 하루 읽기 ${num(p.calls_day, 0)}회 (주기 제안값)`, [head, ...rows].map((l) => fit(l, W - 2)), W);
}

// owner 2026-11-21 "tui를 개편하고 최적화하자": 결론 한 줄 → 타일 → 경보(있을 때만) → 방향 실거래 → 잔고 → 운영·페이퍼 한 줄씩.
// 돈 계산·유망 순서·기회 표는 m 돈 계산 탭으로 (한 화면 안에 결론이 먼저 보이게).
export function home(d, st, W) {
  const L = [];
  L.push(C.bold('결론 ') + verdictLine(d));
  L.push(...kpiTiles(d, W));
  const checks = watchRows(d), badC = checks.filter((c) => !c.ok);
  const jobs = jobRows(d.jobs), badJ = jobs.filter((j) => j.bad);
  if (badC.length || badJ.length) L.push(...card(`경보 · 감시 경보 ${badC.length} · 잡 이상 ${badJ.length}`, [
    ...badC.map((c) => `${C.red('!')} ${c.label}: ${c.detail}`),
    ...badJ.map((j) => `${C.red('!')} ${j.label} ${j.state}`),
  ], W, C.bred));
  L.push(...dirBox(d, W));
  { const bb = balanceBox(d, W); if (bb.length) L.push(...bb); }
  const desk = d.desk || {}, eq = desk.equity || {}, pts = d.points || {}, carry = d.carry || {}, cnt = d.board?.counts?.all || {};
  const { aggr, main } = quickOf(d), best = aggr || main, next = nextCand(d.board || {});
  L.push(...box('페이퍼·후보 (자세히는 m 돈 계산)', [
    `${C.dim(fit('페이퍼', 7))} 최고 ${best ? pn(best.day_bps, sgn(best.day_bps, 1) + 'bp/일') : '·'} ${C.dim(best?.id || '')} · 데스크 $${num(eq.equity, 2)} 실현 ${pn(eq.realized, sgn(eq.realized, 2))} · 포인트 순 ${pn(pts.summary?.net_usd, sgn(pts.summary?.net_usd, 2, '$'))} · 캐리 체결 ${num(carry.metrics?.trades?.closed)} 열림 ${num(carry.status?.open?.length ?? 0)}`,
    `${C.dim(fit('후보', 7))} 검증 통과 ${num(cnt.real ?? 0)} · 유망 ${num(cnt.promising)} · 지켜봄 ${num(cnt.watching)} · 다음 ${next ? `${shortName(next.name)} ${C.dim(next.eta?.line || '')}` : C.dim('주문기 있는 유망 후보 없음')}`,
    `${C.dim(fit('운영', 7))} ${badC.length ? C.bred(`감시 경보 ${badC.length}`) : C.green(`감시 ${checks.length} 정상`)} · ${badJ.length ? C.bred(`잡 이상 ${badJ.length}`) : C.green(`잡 ${jobs.length} 정상`)} · ${Object.entries(d.board?.sources || {}).map(([k, v]) => `${v.ok ? C.green('●') : C.red('●')} ${k}`).join(' ')}`,
  ].map((l) => clip(l, W)), W));
  return L;
}

// m 돈 계산: 예전 홈 아래쪽 (돈 계산 표 · 지금 상태 · 실전에 가까운 순서 · 기회). 스크롤.
export function moneyTab(d, st, W) {
  const b = d.board || {}, out = [];
  out.push(...nowBox(d, W));
  out.push(...moneyBox(d, W));
  out.push('');
  // Forward record first (it is the live evidence), then its mean; replay bp shown beside it, never instead of it.
  const fw = (r) => (r.fwd_n ?? 0) >= 20 && r.fwd_bps != null;
  const near = (b.rows || []).filter((r) => r.status === 'promising' || r.status === 'real')
    .sort((a, c) => (fw(c) - fw(a)) || ((c.fwd_bps ?? -1e9) - (a.fwd_bps ?? -1e9)) || (c.net_bps ?? -1e9) - (a.net_bps ?? -1e9)).slice(0, 6);
  const nw = Math.max(20, W - 9 - 16 - 9 - 9 - 7 - 26 - 7);
  out.push(...box('실전에 가까운 순서 (앞으로 20건 이상 먼저, 앞으로 bp 순 · 전부는 2번 판정판)', [
    C.dim(`${fit('상태', 9)} ${fit('영역', 16)} ${fit('이름', nw)} ${fit('과거 bp', 9, 'right')} ${fit('앞으로 bp', 9, 'right')} ${fit('앞으로', 7, 'right')} ${fit('검증까지', 26)}`),
    ...near.map((r) => `${stTag(r.status)} ${fit(r.area, 16)} ${fit(shortName(r.name), nw)} ${pn(r.net_bps, fit(sgn(r.net_bps, 1), 9, 'right'))} ${pn(r.fwd_bps, fit(sgn(r.fwd_bps, 1), 9, 'right'))} ${fit(num(r.fwd_n), 7, 'right')} ${C.dim(fit(r.eta?.line || r.stage || '', 26))}`),
  ], W));
  if (d.chance) out.push('', ...chanceBox(d.chance, W, d.chanceM));
  st.mtop = Math.max(0, Math.min(st.mtop || 0, out.length - 5));
  return out.slice(st.mtop);
}

export function board(d, st, W) {
  const rows = boardSort(d.board?.rows || [], st);
  st.sel = Math.max(0, Math.min(st.sel, rows.length - 1));
  const head = `${C.dim('상태')} ${C.bold(st.filter === 'all' ? '전체' : STATUS[st.filter]?.ko)}  ${C.dim('정렬')} ${C.bold({ status: '상태', net: '과거 bp', n: '과거 건수', fwd: '앞으로 건수' }[st.sort])}  ${st.q ? `${C.dim('찾기')} ${C.bold(st.q)}  ` : ''}${C.dim(`${rows.length}줄`)}`;
  const nw = Math.max(16, W - 2 - 9 - 18 - 9 - 7 - 9 - 7 - 30 - 8);
  const L = [head, C.dim(`  ${fit('상태', 9)} ${fit('영역', 18)} ${fit('이름', nw)} ${fit('과거 bp', 9, 'right')} ${fit('과거', 7, 'right')} ${fit('앞으로 bp', 9, 'right')} ${fit('앞으로', 7, 'right')} ${fit('검증까지', 30)}`)];
  const detailH = st.open ? 9 : 0;
  const view = Math.max(3, st.rows - L.length - detailH);
  st.top = Math.min(Math.max(st.top, st.sel - view + 1), st.sel);
  st.top = Math.max(0, Math.min(st.top, Math.max(0, rows.length - view)));
  for (const [i, r] of rows.slice(st.top, st.top + view).entries()) {
    const on = st.top + i === st.sel;
    const line = `${on ? C.bcyan('▶') : ' '} ${stTag(r.status)} ${fit(r.area, 18)} ${fit(r.name, nw)} ${pn(r.net_bps, fit(sgn(r.net_bps, 1), 9, 'right'))} ${fit(num(r.n), 7, 'right')} ${pn(r.fwd_bps, fit(sgn(r.fwd_bps, 1), 9, 'right'))} ${fit(num(r.fwd_n), 7, 'right')} ${C.dim(fit(r.eta?.line || '', 30))}`;
    L.push(on ? C.bold(line) : line);
  }
  if (!rows.length) L.push(C.dim('  해당하는 줄이 없습니다'));
  while (L.length < st.rows - detailH) L.push('');
  if (st.open && rows[st.sel]) {
    const r = rows[st.sel];
    L.push(...box(`상세 · ${r.name}`, [
      `${stTag(r.status, 12)} ${C.dim('영역')} ${r.area}  ${C.dim('출처')} ${r.src}  ${C.dim('단계')} ${r.stage || '·'}`,
      `${C.dim('순 bp')} ${pn(r.net_bps, sgn(r.net_bps, 1))}  ${C.dim('하한')} ${sgn(r.lo_bps, 1)}  ${C.dim('건수')} ${num(r.n)}  ${C.dim('앞으로')} ${num(r.fwd_n)} ${r.fwd_bps != null ? `(${sgn(r.fwd_bps, 1)}bp)` : ''}`,
      `${C.dim('검증까지')} ${r.eta?.line || '·'}`,
      `${C.dim('이유')} ${r.why || '·'}`,
      `${C.dim('8749 에서')} http://127.0.0.1:8749/opps${r.link || ''}`,
    ], W));
  }
  return L;
}

export function deskTab(d, st, W) {
  const desk = d.desk || {};
  if (!desk.ready) return [C.dim('데스크 기록이 아직 없습니다')];
  const eq = desk.equity || {};
  const L = box(`모의 자동거래 데스크 (페이퍼)${desk.trade_usd ? `  거래 1건 $${num(desk.trade_usd)}` : ''}`, [
    `자산 ${C.bold('$' + num(eq.equity, 2))}  실현 ${pn(eq.realized, sgn(eq.realized, 2))}  미실현 ${pn(eq.unreal, sgn(eq.unreal, 2))}  닫힘 ${num(desk.closed)} 이김 ${num(desk.wins)}  시작 ${ago(desk.started_at, d.now)}  갱신 ${ago(desk.last_at, d.now)}`,
    `${C.cyan(spark((desk.curve || []).map((x) => x.equity), Math.min(W - 4, 120)))}`,
  ], W);
  L.push('', ...box('계좌', (desk.accounts || []).map((a) => `${fit(a.venue, 12)} ${fit(a.chain, 18)} ${a.asset} 입금 $${num(a.deposit)}  사용 $${num(a.used, 2)}  여유 $${num(a.free, 2)}  실현 ${pn(a.realized, sgn(a.realized, 2))}`), W));
  L.push('', ...box(`열린 포지션 ${num((desk.positions || []).length)}`, (desk.positions || []).length ? (desk.positions || []).map((p) =>
    `${fit(p.c, 8)} ${fit(p.type, 11)} ${fit(p.legs.map((l) => `${l.side === 'buy' ? '매수' : '매도'} ${l.venue}`).join(' / '), 30)} 진입 엣지 ${fit(sgn(p.edge_bps, 1) + 'bp', 9, 'right')} 지금 ${pn(p.unreal_bps, fit(sgn(p.unreal_bps, 1) + 'bp', 9, 'right'))} ${pn(p.unreal_usd, sgn(p.unreal_usd, 2, '$'))}  ${C.dim(ago(p.opened_at, d.now))}`) : [C.dim('없음')], W));
  L.push('', ...missedBox(desk, W));
  L.push('', ...liveBox(d.live, W));
  L.push('', ...ladderBox(d.plan, W));
  const feed = (desk.feed || []).slice().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, Math.max(3, st.rows - L.length - 3));
  L.push('', ...box('최근 기록', feed.map((f) => `${C.dim(fit(ago(f.at, d.now), 11))} ${f.kind === 'open' ? C.cyan('진입') : f.kind === 'close' ? C.magenta('청산') : f.kind === 'skip' ? C.yellow(f.why === 'below_min_order' ? '최소미달' : f.why === 'REJECT_SIZE' ? '사이즈거절' : '잔고부족') : f.kind} ${fit(f.c, 7)} ${fit(f.type, 11)} ${f.edge_bps != null ? `엣지 ${sgn(f.edge_bps, 1)}bp` : ''}${f.pnl_usd != null ? `  손익 ${pn(f.pnl_usd, sgn(f.pnl_usd, 2, '$'))}` : ''}${f.reason ? C.dim(`  ${f.reason}`) : ''}`), W));
  return L;
}

// live gap book (Paradex and Variational legs read in the same seconds). Manual signals are not shown (owner 2026-11-21 손매매 유혹 제거).
export function liveBox(lv, W) {
  if (!lv) return box('실시간 묶음', [C.dim('기록 없음 (fcopp-scan 이 다음 정각 스캔에서 paper_live.json 을 씀)')], W);
  const ven = Object.entries(lv.venues).map(([v, x]) => `${v} ${num(x.n)}`).join('  ');
  const rows = [`${C.dim('갱신')} ${lv.at ? ago(lv.at) : '·'}  ${C.dim('거래소')} ${ven || '·'}  ${C.dim('열림')} ${num(lv.open)}  ${C.dim('대기')} ${num(lv.pending)}  ${C.dim('닫힘')} ${num(lv.closed)}${lv.dropped.length ? C.yellow(`  빠짐 ${lv.dropped.join(', ')}`) : ''}`];
  for (const p of lv.pairs.slice(0, 6)) rows.push(`  ${fit(p.pair, 24)} ${fit(num(p.n), 5, 'right')}건  평균 ${pn(p.mean_bps, fit(sgn(p.mean_bps, 1) + 'bp', 9, 'right'))}  승률 ${num(p.win * 100)}%`);
  return box('실시간 묶음', rows, W);
}

// entries the desk let pass (paper positions in target buckets it did not take) and the venue minimum order at this size
export function missedBox(desk, W) {
  const m = desk.missed || [];
  const rows = [m.length ? m.map((x) => `${x.ko} ${C.bold(num(x.n))}`).join('   ') : C.dim('놓친 거래 없음')];
  const mo = desk.minorder;
  if (!mo) rows.push(C.dim('거래소 최소 주문 규격 없음 (다음 스캔에서 받음)'));
  else for (const v of mo.venues) rows.push(`${fit(v.venue, 12)} 시장 ${fit(num(v.markets), 4, 'right')}  $${num(desk.trade_usd)} 주문이 최소 미달 ${v.below_at_size ? C.yellow(num(v.below_at_size)) : '0'}${v.worst.length ? C.dim(`  큰 최소 ${v.worst.map((w) => `${w.c} $${num(w.min_usd, 2)}`).join(', ')}`) : ''}`);
  return box('놓친 거래 · 최소 주문', rows, W);
}

// budget ladder from placement_plan.json: what each budget buys (estimate from replay), the current budget marked
export function ladderBox(p, W) {
  if (!p || !(p.ladder || []).length) return box('예산 사다리', [C.dim('배치 계획 없음 (run.mjs place 가 placement_plan.json 을 씀)')], W);
  const rows = p.ladder.map((r) => {
    const cur = r.budget_usd === p.budget_usd;
    const line = `${cur ? '▶' : ' '} 예산 ${fit('$' + num(r.budget_usd), 8, 'right')}  거래 1건 ${fit('$' + num(r.trade_usd), 7, 'right')}  ${r.ok
      ? `초과 하루 ${fit('$' + num(r.excess_usd_day, 2), 7, 'right')}  연 ${fit(num(r.apy_pct, 1) + '%', 6, 'right')}`
      : C.dim(r.why === 'below_min_venue' ? '거래소 최소 입금 미달' : '최소 거래 미달')}`;
    return cur ? C.bold(line) : line;
  });
  const split = (p.venues || []).map((v) => `${v.venue} $${num(v.target_usd)}`).join(' · ');
  rows.push(C.dim(`지금 배치 ${split || '없음'}${p.idle_usd ? ` · 대기 $${num(p.idle_usd)} ${p.hub || ''}` : ''}  (재생 추정, 실주문 아님)`));
  return box('예산 사다리', rows, W);
}

export function ops(d, st, W) {
  const checks = watchRows(d);
  const loop = d.health?.watch?.loop;
  const L = box(`감시 ${d.health?.watch?.at ? C.dim(ago(d.health.watch.at, d.now)) : ''}${loop ? C.dim(`  스캔 연속 실패 ${loop.fail_streak}`) : ''}`, checks.length ? checks.map((c) =>
    `${c.ok ? C.green('● 정상') : C.bred('● 경보')} ${fit(c.label, 30)} ${fit(c.detail, Math.max(20, W - 60))} ${C.dim(c.since ? ago(c.since, d.now) + '부터' : '')}`) : [C.dim('감시 기록 없음 (fcopp-scan 이 매시 :20 에 씀)')], W);
  L.push('', ...box('잡 (launchd)', jobRows(d.jobs).map((j) => `${j.bad ? C.bred('● 이상') : C.green('● 정상')} ${fit(j.label, 34)} ${fit(j.what, 26)} ${j.bad ? C.red(j.state) : C.dim(j.state)}`), W));
  const b = d.board || {};
  L.push('', ...box('계속 시도', (b.tries || []).map((t) => `${t.stalled ? C.bred('● 멈춤') : C.green('● 도는 중')} ${fit(t.name, 22)} ${fit(`누적 ${num(t.total)}`, 12)} ${fit(t.line || '', Math.max(10, W - 60))} ${C.dim(ago(t.at, d.now))}`), W));
  const h = d.health || {};
  L.push('', ...box('원천 데이터', Object.entries(h.sources || {}).map(([k, v]) => `${v.retired ? C.gray('● 은퇴') : v.ok ? C.green('● 정상') : C.bred('● 늦음')} ${fit(k, 24)} ${fit(`${num(v.lag_h, 1)}h`, 9, 'right')} ${C.dim(v.last ? ago(v.last, d.now) : '')}`), W));
  return L;
}

export function farm(d, st, W) {
  const p = d.points || {}, s = p.summary || {}, pos = p.pos || {};
  const L = box('포인트 농사 (페이퍼)', [
    `순 ${pn(s.net_usd, sgn(s.net_usd, 2, '$'))}  펀딩 ${pn(s.funding_usd, sgn(s.funding_usd, 2, '$'))}  스프레드 비용 $${num(s.spread_usd, 2)}  거래량 $${num(s.volume_usd)}  부스트 OI·h ${num(s.boosted_oi_usd_h)}  $1k 부스트 시간당 비용 ${num(s.cost_per_k_boosted_h, 4)}`,
    pos.sym ? `포지션 ${C.bold(pos.sym)}  RH ${pos.rh}  Core ${pos.core}  명목 $${num(pos.notional)}  ${num(pos.hours, 1)}시간  펀딩 ${sgn(pos.funding_usd, 4, '$')}` : C.dim('포지션 없음'),
    ...(p.programs || []).map((g) => `${g.status === 'active' ? C.green('●') : C.gray('●')} ${fit(g.name, 44)} ${C.dim(`확인 ${g.checked_on || '·'} · 지급 ${g.drop || '·'}`)}`),
  ], W);
  const c = d.carry || {}, m = c.metrics || {}, fn = m.funnel || {}, sg = m.signals || {};
  const reasons = Object.entries(sg.reasons || {}).sort((a, b) => b[1] - a[1]);
  L.push('', ...box('펀딩 캐리 forward (페이퍼)', [
    `최근 틱 ${c.status?.last_tick ? ago(c.status.last_tick, d.now) : '·'}  지연 ${num(c.status?.lag_min)}분  열림 ${num(c.status?.open?.length ?? 0)}  닫힘 ${num(m.trades?.closed)}  실행 ${c.loop?.fail_streak ? C.red(`연속 실패 ${c.loop.fail_streak}`) : C.green('정상')}`,
    `걸러짐  전체 ${num(fn.all_pairs)} → 깨끗 ${num(fn.clean)} → 8h 비용 초과 ${num(fn.clean_8h_gt_cost)} → 사전 ${num(fn.prescreen)} → 채택 ${C.bold(num(sg.accepted))}`,
    ...reasons.slice(0, 6).map(([k, v]) => `  ${fit(CARRY_WHY[k] || k, 32)} ${C.yellow('█'.repeat(Math.max(1, Math.round((v / (reasons[0][1] || 1)) * 30))))} ${num(v)}`),
  ], W));
  return L;
}

const CARRY_WHY = {
  cost_not_recovered_in_hold: '보유 시간 안에 비용 회수 못 함', direction_run_short: '펀딩 방향 지속이 짧음', book_history_sparse: '호가 기록 부족',
  venue_not_simulable: '시뮬 못 하는 거래소', direction_unstable_24h: '24시간 방향 불안정', low_leg_volume: '한쪽 거래량 낮음', price_basis_mismatch: '가격 기준 불일치',
};
// pre-validation verdicts: one block per run (runs/prevalid-*/summary.json), each table column sized to its widest cell
function table(t, W) {
  const cells = [t.cols, ...t.rows].map((r) => r.map((v) => (v == null ? '·' : typeof v === 'number' ? String(v) : String(v))));
  const ws = t.cols.map((_, i) => Math.min(40, Math.max(...cells.map((r) => width(r[i] ?? '')))));
  const line = (r, head) => r.map((v, i) => fit(v, ws[i], i === 0 || head ? 'left' : 'right')).join('  ');
  return [C.dim('  ' + t.title), '  ' + C.dim(line(cells[0], true)), ...cells.slice(1).map((r) => {
    const l = '  ' + line(r);
    const net = Number(r.at(-1));
    return Number.isFinite(net) && net < 0 ? l.replace(/(\S+)\s*$/, (m) => C.red(m)) : l;
  })];
}
// F observation line: forward paper result of the frozen rule (observe only, outside the fcgrid verdict)
export function obsBlock(o, W, now = Date.now()) {
  if (!o) return [];
  const f = (v, k = 1) => (v == null ? '·' : v.toFixed(k));
  const out = [...box(`${o.title} · 관찰 전용 · ${o.last_step_at ? ago(o.last_step_at, now) : '아직 안 돎'}`, [], W)];
  out.push(C.dim(`규칙 ${o.rule}. 재생 기준 비용 전 ${o.research?.gross_bp}bp, 1시간 지연 ${o.research?.gross_bp_lag1h}bp`));
  out.push(...table({ title: '전진 결과', cols: ['건수', '비용 전 bp', '순 bp', '일수', '일 t', '열린 포지션'],
    rows: [[o.trades, f(o.gross_bp), f(o.net_bp), o.days, f(o.day_t, 2), o.open.map((x) => `${x.coin} ${x.dir > 0 ? '롱' : '숏'} ${x.venue}`).join(', ') || '없음']] }, W));
  const zs = Object.entries(o.coins).filter(([, c]) => c.last_z != null).map(([k, c]) => `${k} ${c.last_z > 0 ? '+' : ''}${c.last_z.toFixed(1)}`);
  if (zs.length) out.push(C.dim('지금 z (|z|≥2 진입): ' + zs.join('  ')));
  out.push('');
  return out;
}

export function check(d, st, W) {
  const runs = d.checks || [];
  const out = [...obsBlock(d.obs, W, d.now)];
  if (!runs.length) return [...out, C.dim('사전 검증 기록이 없습니다 (~/.perpdex-lab/fcresearch/runs/prevalid-*/summary.json).')];
  for (const r of runs) {
    out.push(...box(`${r.title} · ${r.at}`, [], W));
    out.push(C.bold(r.verdict), C.dim('기준: ' + r.rule));
    for (const it of r.items || []) {
      const tag = it.verdict === '기각' ? C.bred(` ${it.verdict} `) : it.verdict === '통과' ? C.bgreen(` ${it.verdict} `) : C.byellow(` ${it.verdict} `);
      out.push('', `${tag} ${C.bold(it.name)}  ${C.dim(it.why || '')}`);
      for (const t of it.tables || []) out.push(...table(t, W));
    }
    if (r.files) out.push('', C.dim('원본: ' + r.files));
    out.push('');
  }
  st.ctop = Math.max(0, Math.min(st.ctop || 0, out.length - 5));
  return out.slice(st.ctop);
}

// every open paper position: held time, % vs entry, which rule closes it and how far that rule is (lib/fcpos)
const fmtHr = (h) => (h == null ? '' : Math.abs(h) < 1 ? `${Math.round(h * 60)}분` : `${h.toFixed(1)}h`);
export function posTab(d, st, W) {
  const v = d.pos;
  if (!v) return [C.dim('포지션 장부를 읽지 못했습니다.')];
  const ctl = v.rows.filter((r) => r.group).length;
  const out = [...box(`보유 포지션 ${v.rows.length}건 (전부 페이퍼, 청산 빠른 순${ctl ? ` · 대조군 ${ctl}건은 기각된 장부의 기준선, 흐리게` : ''})`, [], W)];
  out.push(C.dim(`${fit('장부', 14)} ${fit('종류', 22)} ${fit('보유', 5, 'right')} ${fit('평균 보유', 9, 'right')} ${fit('평균 순bp', 10, 'right')} ${fit('최악', 8, 'right')} ${fit('1h 청산', 8, 'right')} ${fit('경고', 5, 'right')}`));
  for (const g of v.groups) out.push(`${fit(g.ledger, 14)} ${g.group ? C.dim(fit(`${g.type} ${g.group}`, 22)) : fit(g.type, 22)} ${fit(num(g.n), 5, 'right')} ${fit(fmtHr(g.mean_held_h), 9, 'right')} ${pn(g.mean_net_bp, fit(sgn(g.mean_net_bp, 1), 10, 'right'))} ${pn(g.worst_bp, fit(sgn(g.worst_bp, 1), 8, 'right'))} ${fit(num(g.closing_1h), 8, 'right')} ${g.flagged ? C.byellow(fit(num(g.flagged), 5, 'right')) : fit('0', 5, 'right')}`);
  out.push('');
  const nw = Math.max(16, W - 12 - 18 - 7 - 8 - 8 - 10 - 30 - 18);
  out.push(C.dim(`${fit('장부', 12)} ${fit('종류', 18)} ${fit('보유', 7, 'right')} ${fit('가격%', 8, 'right')} ${fit('순bp', 8, 'right')} ${fit('청산까지', 10, 'right')} ${fit('청산 조건 · 거리', 30)} ${fit('이름', nw)} 상태`));
  for (const r of v.rows) {
    const left = r.left_h == null ? '기한 없음' : r.left_h <= 0 ? `지남 ${fmtHr(-r.left_h)}` : fmtHr(r.left_h);
    const cond = (r.trigger || r.rule) + (r.trigger_dist_bp != null ? ` ${r.trigger_dist_bp.toFixed(0)}bp 남음` : '');
    const stt = r.state === '보유' ? C.dim(r.state) : C.byellow(r.state);
    out.push(`${fit(r.ledger, 12)} ${r.group ? C.dim(fit(`${r.type}·대조`, 18)) : fit(r.type, 18)} ${fit(fmtHr(r.held_h), 7, 'right')} ${pn(r.price_bp, fit(r.price_bp == null ? '' : (r.price_bp / 100).toFixed(2), 8, 'right'))} ${pn(r.net_bp, fit(sgn(r.net_bp, 1), 8, 'right'))} ${fit(left, 10, 'right')} ${fit(cond, 30)} ${fit(r.name, nw)} ${stt}`);
  }
  st.ptop = Math.max(0, Math.min(st.ptop || 0, out.length - 5));
  return out.slice(st.ptop);
}

// unified journal ~/.perpdex-lab/journal.db (lib/fcjournal/db.mjs): per book summary, then the latest entries and exits
const LEDGER_KO = { fcopp_paper: '스냅샷', fcopp_live: '호가 전진', fcopp_real: '현물·선물', fcopp_desk: '데스크', fcgrid_forward: '그리드', obs_prem: '프리미엄 관찰', fcunlock: '언락 헤지', fcvault: '볼트 주차', fcopp_exec: '실거래' };
export function journalTab(d, st, W) {
  const j = d.journal;
  if (!j) return [C.dim('일지가 아직 없습니다. node scripts/fcjournal.mjs sync 가 처음 돌면 생깁니다 (매시 :35).')];
  const out = [...box(`통합 거래 일지 ${num(j.total)}행 (추가만, 전부 페이퍼) · ${j.file}`, [], W)];
  out.push(C.dim(`${fit('장부', 12)} ${fit('전략', 22)} ${fit('묶음', 6)} ${fit('건수', 5, 'right')} ${fit('보유', 5, 'right')} ${fit('청산', 5, 'right')} ${fit('승률', 6, 'right')} ${fit('평균 실현bp', 11, 'right')} ${fit('실현/예측', 9, 'right')}`));
  for (const r of j.summary) out.push(`${fit(LEDGER_KO[r.ledger] || r.ledger, 12)} ${fit(r.strategy || '', 22)} ${r.grp ? C.dim(fit(r.grp, 6)) : fit('', 6)} ${fit(num(r.n), 5, 'right')} ${fit(num(r.open), 5, 'right')} ${fit(num(r.closed), 5, 'right')} ${fit(r.win_pct == null ? '' : `${r.win_pct}%`, 6, 'right')} ${pn(r.mean_bp, fit(sgn(r.mean_bp, 1), 11, 'right'))} ${fit(r.mean_rp == null ? '' : String(r.mean_rp), 9, 'right')}`);
  out.push('', ...whyLines(j, W), '');
  const nw = Math.max(10, W - 11 - 7 - 12 - 18 - 8 - 22 - 7 - 7 - 6 - 9 - 10);
  out.push(C.dim(`${fit('시각', 11)} ${fit('상태', 6)} ${fit('장부', 12)} ${fit('전략', 18)} ${fit('코인', 8)} ${fit('거래소', 22)} ${fit('예측', 7, 'right')} ${fit('비용', 7, 'right')} ${fit('이유', 6)} ${fit('실현bp', 9, 'right')} ${fit('메모', nw)}`));
  for (const t of j.recent) {
    const at = (t.exit_at || t.entry_at || '').slice(5, 16).replace('T', ' ');
    out.push(`${fit(at, 11)} ${t.status === 'open' ? C.dim(fit('보유', 6)) : fit('청산', 6)} ${fit(LEDGER_KO[t.ledger] || t.ledger, 12)} ${fit(t.strategy || '', 18)} ${fit(t.coin || '', 8)} ${fit(t.venue || '', 22)} ${fit(t.pred_edge_bp == null ? '' : sgn(t.pred_edge_bp, 1), 7, 'right')} ${fit(t.exp_cost_bp == null ? '' : String(Math.round(t.exp_cost_bp * 10) / 10), 7, 'right')} ${fit(t.exit_reason || '', 6)} ${pn(t.realized_bp, fit(t.realized_bp == null ? '' : sgn(t.realized_bp, 1), 9, 'right'))} ${fit(t.memo || '', nw)}`);
  }
  st.jtop = Math.max(0, Math.min(st.jtop || 0, out.length - 5));
  return out.slice(st.jtop);
}

// why rows (lib/fcjournal/why.mjs): entry reason, exit reason, cause tags, pnl split; then tag counts, proposals, rejects
const TAG_KO = { SIGNAL_RIGHT: '신호 맞음', SIGNAL_WRONG: '신호 틀림', FEE_ATE_EDGE: '수수료가 엣지 먹음', SLIPPAGE_THIN_BOOK: '얇은 호가 슬리피지', FUNDING_DRAG: '펀딩 부담',
  TP_EARLY: '익절 이름', SL_THEN_REVERSED: '손절 뒤 반등', BTC_DOMINATED: 'BTC 따라감', EVENT_SHOCK: '이벤트 충격', TIME_EXIT_FLAT: '시간 청산 제자리', NO_CONTEXT: '시장 데이터 없음', PARTS_ESTIMATED: '분해 추정' };
export function whyLines(j, W) {
  const out = [];
  const why = j.why || [];
  out.push(...box(`왜 이겼고 왜 졌나 (규칙 ${why[0]?.rules_version || 'why'}, LLM 없음) · 최근 ${why.length}건`, [], W));
  if (!why.length) out.push(C.dim('  아직 분석된 거래가 없습니다 (sync 가 청산 직후 계산).'));
  for (const r of why.slice(0, 15)) {
    const at = (r.exit_at || '').slice(5, 16).replace('T', ' ');
    const c = r.entry_ctx, sig = r.signal || {};
    out.push(`${fit(at, 11)} ${fit(LEDGER_KO[r.ledger] || r.ledger, 10)} ${fit(r.strategy || '', 14)} ${fit(r.coin || '', 7)} ${fit(r.reason || '', 6)} ${pn(r.realized_bp, fit(sgn(r.realized_bp, 1), 8, 'right'))}  = 신호 ${sgn(r.signal_bp, 1)} 수수료 ${sgn(r.fee_bp, 1)} 슬리피지 ${sgn(r.slip_bp, 1)} 펀딩 ${sgn(r.funding_bp, 1)} 타이밍 ${sgn(r.timing_bp, 1)}`);
    const why1 = `진입 예측 ${r.pred_edge_bp == null ? '기록 없음' : `${sgn(r.pred_edge_bp, 1)}bp`} 비용 ${r.exp_cost_bp == null ? '기록 없음' : `${r.exp_cost_bp}bp`}${sig.src ? ` ${sig.src}` : ''}${c ? ` | 1h ${c.vol_1h_bp ?? '-'} 24h ${c.vol_24h_bp ?? '-'} 펀딩 ${c.funding_1h_bp ?? '-'} OI24 ${c.oi_chg_24h_pct ?? '-'}% 스프레드 ${c.spread_bps ?? '-'} BTC1h ${c.btc_1h_bp ?? '-'}` : ' | 시장 데이터 없음'} | MFE ${r.mfe_bp ?? '-'} MAE ${r.mae_bp ?? '-'}`;
    out.push(C.dim(fit(`    ${why1}`, W)));
    out.push(fit(`    원인: ${(r.tags || []).map((t) => TAG_KO[t] || t).join(' · ')}`, W));
  }
  if (j.tags?.length) out.push('', C.dim('  원인 태그 분포: ') + j.tags.map((t) => `${TAG_KO[t.tag] || t.tag} ${t.n}건 ${sgn(t.mean_bp, 1)}bp`).join(' · '));
  const props = (j.proposals?.items || []).filter((p) => p.status === '승인 대기');
  out.push('', ...box(`필터 제안 승인 대기 ${props.length}건 (60/40 PASS_RULE, 자동 적용 없음)`, [], W));
  if (!props.length) out.push(C.dim('  제안 없음 (일요일 09:00 주간 리포트가 만듦)'));
  for (const p of props.slice(0, 8)) out.push(fit(`  ${p.after?.pass ? 'PASS  ' : '불통과'} ${p.strategy} ${p.rule} | 빠지는 ${p.removed?.n}건 ${sgn(p.removed?.mean_bp, 1)}bp | 남는 평균 ${sgn(p.before?.mean_bp, 1)} → ${sgn(p.after?.mean_bp, 1)}bp`, W));
  if (j.issues?.length) {
    out.push('', ...box(`거래소 이슈 ${j.issues.length}건 (실주문 거절·슬리피지·부분 체결·지연, 최근순)`, [], W));
    for (const r of j.issues.slice(0, 8)) out.push(fit(`  ${(r.at || '').slice(5, 16).replace('T', ' ')} ${fit(r.venue, 10)} ${fit(r.kind, 8)} ${fit(String(r.code ?? ''), 14)} ${r.sym ?? ''} ${r.side ?? ''} ${r.detail ?? ''}`, W));
  }
  if (j.rejects?.length) {
    out.push('', ...box(`사이즈 가드·주문 거절 ${j.rejects.length}건`, [], W));
    for (const r of j.rejects.slice(0, 8)) out.push(fit(`  ${(r.ctx?.at || r.recorded_at || '').slice(5, 16).replace('T', ' ')} ${r.reject_code} ${r.signal?.key ?? r.signal?.coin ?? ''} ${r.ctx?.detail ?? r.ctx?.why ?? ''}`, W));
  }
  return out;
}

// venue functional checks, testnet only (lib/venuecheck/state.mjs): PASS count per venue, functional_ok, what blocks the rest,
// testnet vs mainnet spec differences. exec orders only on functional_ok venues.
const VC_KO = { auth: '인증', balance_positions: '잔고·포지션', specs: '사양', size_guard: '사이즈 가드', market_roundtrip: '시장가 왕복', post_only: '메이커',
  trigger: '손절·익절', partial_fill: '부분 체결', leverage: '레버리지', resilience: '재시도·동기화', kill_switch: '긴급 청산' };
const VC_ST = { PASS: (x) => C.green(x), FAIL: (x) => C.bred(x), BLOCKED: (x) => C.yellow(x) };
export function venueTab(d, st, W) {
  const v = d.venues;
  if (!v?.rows?.length) { const o = [C.dim('거래소 기능 검증 결과가 없습니다. node scripts/venuecheck.mjs 로 테스트넷 체크리스트를 돌리세요.'), ...testsBlock(d, W)]; st.vtop = Math.max(0, Math.min(st.vtop || 0, o.length - 5)); return o.slice(st.vtop); }
  const ok = v.rows.filter((r) => r.functional_ok).map((r) => r.venue);
  const out = [...box(`거래소 기능 검증 (테스트넷 전용, 수익성 판단 없음) · functional_ok ${ok.length ? ok.join(', ') : '없음 → exec 주문 안 함'}${v.at ? ` · ${ago(v.at, d.now)}` : ''}`, [], W)];
  const ids = Object.keys(VC_KO);
  out.push(C.dim(`${fit('거래소', 12)} ${fit('상태', 10)} ${fit('PASS', 6, 'right')} ${fit('ok', 3)} ${ids.map((c) => fit(VC_KO[c], 6)).join(' ')}`));
  for (const r of v.rows) {
    const cells = ids.map((c) => { const s = r.checks[c]; return s ? (VC_ST[s] || ((x) => x))(fit(s === 'PASS' ? 'PASS' : s === 'FAIL' ? 'FAIL' : '막힘', 6)) : C.gray(fit('·', 6)); }).join(' ');
    out.push(`${fit(r.venue, 12)} ${fit(r.status, 10)} ${fit(`${r.pass}/${r.total}`, 6, 'right')} ${r.functional_ok ? C.bgreen(fit('◆', 3)) : C.gray(fit('-', 3))} ${cells}`);
  }
  for (const r of v.rows) {
    if (r.functional_ok) continue;
    out.push('', C.bold(`${r.venue}`) + C.dim(`  ${r.at ? ago(r.at, d.now) : '실행 안 함'}${r.sym ? ` · ${r.sym}` : ''}`));
    if (r.note) out.push(fit(`  ${r.note}`, W));
    for (const b of r.blocked.slice(0, 11)) out.push(fit(`  ${(VC_ST[b.status] || ((x) => x))(fit(b.status, 7))} ${fit(VC_KO[b.id] || b.id, 12)} ${b.note ?? ''}`, W));
    if (r.spec_diff.length) out.push(C.dim(fit(`  테스트넷·메인넷 사양 차이 ${r.spec_diff.length}: ${r.spec_diff.slice(0, 8).map((x) => `${x.sym} ${x.field} ${x.testnet}→${x.mainnet}`).join(' · ')}`, W)));
  }
  out.push(...testsBlock(d, W));
  st.vtop = Math.max(0, Math.min(st.vtop || 0, out.length - 5));
  return out.slice(st.vtop);
}

// real money ledger (lib/fcreal/real.mjs realLedger, the same object 8749 /live and the 8077 panel read). Tab 0 shows real
// strategy trades only (owner 2026-11-20): blockers, entries with their basis, balances. Test orders, the fill recorder and
// cadence live on tab 9 (testsBlock).
const EQ_SRC = { mainnet_check: '검증 실행', watch: '읽기 감시', scan: '스캔', engine: '엔진 체결 장부' };
const VAR_KO = { base: '기준 (가격차 닫힘·24h)', tp2_4h: '익절 2bp·4h', tp5_24h: '익절 5bp·24h', close_1h: '1h 청산', tp2_1h: '익절 2bp·1h' };
export function basisLine(b) {
  if (!b) return C.dim('근거 기록 없음');
  const s = b.signal || {};
  const q = (b.quotes || []).map((x) => `${x.side === 'long' ? '롱' : '숏'} ${x.venue} ${x.px}`).join(' / ');
  const g = b.gate ? `판정 ${b.gate.on ? '통과' : '미통과'} n ${b.gate.n} 실현 ${sgn(b.gate.realized_bps, 1)}bp` : '판정 없음';
  return `${b.strategy} ${b.rule} · 가격차 ${sgn(s.gap_bps, 1)}bp 비용 뺀 ${sgn(s.net_bps, 1)}bp (최소 ${s.min_net_bps}) · ${q} · ${g}`;
}
// venuecheck test orders (not strategy), real fill recorder + speed verdict, cadence (moved from tab 0)
export function testsBlock(d, W) {
  const r = d.real, out = [];
  if (!r) return out;
  const t = r.tests || [];
  out.push('', ...box(`검사 주문 ${t.length}건 (venuecheck, 전략 아님, 실거래 탭에 안 나옴)`, [], W));
  for (const x of t.slice(0, 8)) out.push(fit(`${fit((x.at || '').slice(5, 16).replace('T', ' '), 11)} ${fit(x.venue, 10)} ${fit(x.check, 16)} ${fit(x.step ?? '', 22)} ${fit(x.sym, 9)} ${fit('$' + num(x.usd, 2), 8, 'right')} ${x.ok ? C.green('ok') : C.red('실패')}`, W));
  const g = r.gaprec;
  out.push('', ...box('실제 호가 가격차 기록 (10초, 주문 없음)', g ? [] : [C.dim('기록 없음')], W));
  if (g) {
    const c = g.counts || {};
    out.push(fit(`  표본 ${num(c.samples)} · 신호 ${num(c.signals)} · 얇음 ${num(c.thin)} · 진입 ${num(c.entries)} · 보유 ${g.open} · ${C.dim(g.at ? ago(Date.parse(g.at), d.now) : '')}`, W));
    out.push(fit(`  속도 판정  ${g.speed?.need_faster ? C.bred(g.speed.note) : g.speed?.note ?? '·'}`, W));
    for (const v of g.variants || []) out.push(fit(`  ${fit(VAR_KO[v.k] || v.k, 22)} n ${fit(num(v.n), 4, 'right')} 평균 ${fit(sgn(v.mean, 1) + 'bp', 9, 'right')} 중앙 ${fit(sgn(v.median, 1) + 'bp', 9, 'right')} 승률 ${v.win}%`, W));
  }
  out.push('', ...box('추적 주기', [], W));
  for (const x of r.cadence || []) out.push(fit(`${fit(x.job, 26)} ${fit(x.every, 22)} ${C.dim(x.what ?? '')}`, W));
  return out;
}
export function realTab(d, st, W) {
  const r = d.real;
  if (!r) return [C.dim(`실거래 장부를 읽지 못했습니다${d.err?.real ? `: ${d.err.real}` : ''}.`)];
  const s = d.trips?.pnl?.strategy || {}, sTot = r.strategy?.totals || {}, out = [];
  const mode = r.exec.mode === 'live' ? C.bgreen('live') : r.exec.mode === 'dry' ? C.yellow('dry') : C.gray('off');
  out.push(...box(`실거래 · 모드 ${mode}${r.exec.stopped ? C.bred(' STOP') : ''}${r.exec.paused?.length ? C.bred(` · 실거래 정지 ${r.exec.paused.join('·')}`) : ''} · 전략 ${s.n ?? 0}건 · 순 ${pn(s.net_usd, sgn(s.net_usd ?? 0, 2, '$'))} (수수료 $${num(s.fees_usd ?? 0, 2)} · 펀딩 ${sgn(s.funding_usd ?? 0, 3, '$')}) · 승률 ${s.win_pct == null ? '·' : s.win_pct + '%'} · 쌍 보유 중앙 ${sTot.median_held_h == null ? '·' : sTot.median_held_h + 'h'} · 잔고 $${num(r.equity_usd, 2)}${unk(r)}`, [], W));
  if (r.exec.blockers?.length) out.push(...r.exec.blockers.map((b) => C.yellow(fit(`  막힘  ${b}`, W))));
  out.push(C.dim(fit(`  청산  ${r.exec.exit_check}`, W)));
  if (d.todo) {
    out.push('', ...box(`운영자 직접 할 일 ${d.todo.owner.length} · 자동으로 도는 것 ${d.todo.auto.length}`, [], W));
    d.todo.owner.forEach((k, i) => out.push(C.yellow(fit(`  ${i + 1}. [${k.area}] ${k.what}`, W))));
    for (const a of d.todo.auto) out.push(fit(`  ${a.state === 'on' ? C.green('돎') : C.red('막힘')} [${a.area}] ${a.what}${a.detail ? C.dim(` · ${a.detail}`) : ''}`, W));
  }
  const pos = [...(r.strategy?.open || []), ...(r.strategy?.closed || []).slice(0, 10)];
  out.push('', ...box('전략 진입 (근거 포함)', pos.length ? [] : [C.dim('실거래 전략 진입 0건')], W));
  for (const p of pos) {
    out.push(`${fit(p.state === 'open' ? '보유' : '청산', 5)} ${fit(p.coin, 8)} ${fit(`${p.long?.venue ?? '?'} 롱 / ${p.short?.venue ?? '?'} 숏`, 26)} 진입 ${fit(sgn(p.entry_net_bps, 1) + 'bp', 9, 'right')} ${fit(p.held_h == null ? '' : p.held_h + 'h', 7, 'right')} ${p.realized_usd == null ? '' : pn(p.realized_usd, sgn(p.realized_usd, 2, '$'))} ${C.dim(p.reason ?? '')}`);
    out.push(C.dim(fit(`      ${strip(basisLine(p.basis))}`, W)));
  }
  // 실거래 학습 (lib/fcscalp/reallearn.mjs): 청산마다 칸·거래소 쉼과 탐색 선택 점수에 반영
  const rl = d.reallearn;
  if (rl) {
    const bl = [...(rl.blocked_venues || []).map((x) => ({ ...x, cell: '모든 칸' })), ...(rl.blocked_cells || []).map((x) => ({ ...x, venue: '전체' })), ...(rl.blocked_pairs || [])];
    out.push('', ...box(`실거래 학습 ${rl.version} · 청산 ${rl.closes}건 반영 · 지금 쉬는 칸 ${bl.length} · 손절 2연속 또는 3건 평균<0 = 그 거래소 24h, 5건 평균<0 = 전체 48h · 거래소 8건 평균<0 = 그 거래소 48h`, [], W));
    for (const b of bl) out.push(C.yellow(fit(`  쉼  ${fit(b.cell, 26)} ${fit(b.venue, 11)} ${b.n}건 평균 ${sgn(b.mean_bps, 1)}bp · ${new Date(b.until).toISOString().slice(5, 16).replace('T', ' ')} UTC 까지`, W)));
    for (const e of (rl.recent || []).slice(-6).reverse())
      out.push(C.dim(fit(`  ${new Date(e.at).toISOString().slice(5, 16).replace('T', ' ')} ${fit(e.cell, 22)} ${fit(e.venue, 11)} ${fit(e.reason ?? '', 10)} ${fit(sgn(e.bps, 1) + 'bp', 9, 'right')} → ${e.action}`, W)));
  }
  const tp = d.trips, SRCK = { strategy: '전략', test: '검사', manual: '수동', convert: '교환' };
  const t2 = (x) => { if (x == null) return '보유 중'; const z = new Date(x), p2 = (n) => String(n).padStart(2, '0'); return `${String(z.getFullYear()).slice(2)}/${p2(z.getMonth() + 1)}/${p2(z.getDate())} ${p2(z.getHours())}:${p2(z.getMinutes())}`; };
  const px = (x) => (x == null ? '·' : String(Number(Number(x).toPrecision(6))));
  // 배율: 실효 (명목 / 진입 때 거래소 잔고) · 거래소 설정. 11-22 이전 거래는 기록이 없어 '·'
  const levTxt = (t) => (t.lev == null && t.lev_set == null ? C.dim('·') : `${t.lev == null ? '·' : num(t.lev, 2) + 'x'}${t.lev_set ? C.dim('/' + num(t.lev_set, 0) + 'x') : ''}`);
  const hist = tp ? `실거래 거래내역 (11-20 부터) · ${tp.page}/${tp.pages} 페이지 · ${tp.total}건 · 배율 = 실효/설정 · 순손익 = 수수료 뺀 값 · [ ] 로 넘김` : '실거래 거래내역';
  // 누적 실수익 (lib/fcreal/cum.mjs): 전략만, 실현(실수수료 차감) + 펀딩 + 미실현, 고점·최대 낙폭
  const cu = tp?.cum?.strategy;
  if (cu) {
    out.push('', ...box(`누적 실수익 ${cu.version} · 전략만 · 11-20 부터 · 펀딩 ${cu.funding_venues.join(',')} 만${cu.funding_missing?.length ? ` (못 읽음 ${cu.funding_missing.join(',')})` : ''}`, [], W));
    out.push(fit(`  합계 ${pn(cu.total_usd, sgn(cu.total_usd, 2, '$'))} = 실현 ${sgn(cu.realized_usd, 2, '$')} (${cu.n}건 승 ${cu.wins}, 수수료 $${num(cu.fees_usd, 2)}) + 펀딩 ${sgn(cu.funding_usd, 3, '$')} + 미실현 ${sgn(cu.unrealized_usd, 2, '$')} (${cu.open.length}건${cu.unrealized_missing ? `, 시세 없음 ${cu.unrealized_missing}` : ''})`, W));
    out.push(C.dim(fit(`  고점 $${num(cu.peak_usd, 2)} · 최대 낙폭 $${num(cu.max_dd_usd, 2)} · 지금 고점 대비 $${num(cu.dd_usd, 2)} · 24h ${sgn(cu.last_24h.usd, 2, '$')} ${cu.last_24h.n}건 · ${cu.days.slice(0, 3).map((x) => `${x.day.slice(5)} ${sgn(x.net_usd, 2, '$')}`).join(' · ')}`, W)));
  }
  out.push('', ...box(hist, tp?.rows?.length ? [] : [C.dim(tp ? '체결 기록 없음 (fcjournal sync 가 쌓음)' : `읽지 못함${d.err?.trips ? `: ${d.err.trips}` : ''}`)], W));
  for (const t of tp?.rows || []) {
    const pnl = t.net_usd == null ? C.dim('보유') : pn(t.net_usd, sgn(t.net_usd, 4, '$'));
    out.push(`${fit(t2(t.opened_at), 14)} ${fit(t2(t.closed_at), 14)} ${fit(t.venue, 11)} ${fit(t.pair ?? t.sym, 10)} ${fit(t.side === 'long' ? '롱' : '숏', 3)} ${fit(px(t.size), 9, 'right')} ${fit(px(t.entry_px), 9, 'right')}→${fit(px(t.exit_px), 9)} ${fit('$' + num(t.notional_usd, 2), 9, 'right')} ${fit(levTxt(t), 11, 'right')} ${fit(pnl, 10, 'right')} ${fit(t.net_bps == null ? '' : sgn(t.net_bps, 1) + 'bp', 8, 'right')} ${C.dim(fit(SRCK[t.source] ?? t.source, 4))} ${C.dim(t.reason_ko ?? '')}`);
  }
  for (const a of tp?.analysis?.by_source || []) out.push(C.dim(fit(`  ${SRCK[a.k] ?? a.k} ${a.n}건 · 승률 ${a.win_pct ?? '·'}% · 순손익 $${num(a.net_usd, 2)} · 건당 평균 ${sgn(a.mean_bps, 2)}bp · 금액가중 ${sgn(a.wavg_bps, 1)}bp · 수수료 $${num(a.fees_usd, 2)}`, W)));
  const vt = r.volume || {}, vu = (x) => (x > 0 ? '$' + num(x, 0) : '·');
  out.push('', ...box(`거래소 잔고 · 거래량 (실거래 체결 금액) 오늘 ${vu(vt.today_usd)} · 7일 ${vu(vt.d7_usd)} · 누적 ${vu(vt.all_usd)}`, [], W));
  out.push(C.dim(`${fit('거래소', 12)} ${fit('잔고', 10, 'right')} ${fit('오늘 거래량', 12, 'right')} ${fit('7일', 10, 'right')} ${fit('누적', 10, 'right')}  읽은 곳`));
  for (const [v, x] of Object.entries(r.venues || {}))
    out.push(`${fit(v, 12)} ${fit(x.equity == null ? '·' : '$' + num(x.equity, 2), 10, 'right')} ${fit(vu(x.vol?.today_usd), 12, 'right')} ${fit(vu(x.vol?.d7_usd), 10, 'right')} ${fit(vu(x.vol?.all_usd), 10, 'right')}  ${C.dim(fit(EQ_SRC[x.equity_src] ?? '', 9))} ${C.dim(x.equity_at ? ago(Date.parse(x.equity_at), d.now) : '')}`);
  out.push('', C.dim(fit('  검사 주문·호가 기록기·추적 주기는 9번 거래소·검사 탭', W)));
  st.rtop = Math.max(0, Math.min(st.rtop || 0, out.length - 5));
  return out.slice(st.rtop);
}

export const VIEWS = { home, board, desk: deskTab, ops, farm, check, pos: posTab, journal: journalTab, venue: venueTab, real: realTab, money: moneyTab };

export function screen(d, st, W, H) {
  const top = header(st, d, W), bot = footer(st, W);
  st.rows = Math.max(5, H - top.length - bot.length);
  let body;
  try { body = VIEWS[st.tab](d, st, W); } catch (e) { body = [C.red(`화면 그리기 실패: ${e.message}`)]; }
  if (d.err.api && !d.board) body = [C.bred('8749 에 연결할 수 없습니다. 아래는 파일에서 읽은 것만 보입니다.'), '', ...body];
  body = body.slice(0, st.rows);
  while (body.length < st.rows) body.push('');
  return [...top, ...body, ...bot].map((l) => clip(l, W));
}
