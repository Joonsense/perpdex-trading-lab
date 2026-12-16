#!/usr/bin/env node
// fctui: the auto trading track in a terminal, instead of a browser tab. Read only (see lib/fctui/data.mjs).
//   node scripts/fctui.mjs                 interactive, refresh every 15 s (board every 60 s)
//   node scripts/fctui.mjs --tab board     start on a tab (home board desk ops farm check pos journal venue)
//   node scripts/fctui.mjs --once [--tab x] [--width 140]   print one screen and exit (no keys, for a quick look or a pipe)
import { refresh } from '../lib/fctui/data.mjs';
import { screen, boardSort, TABS } from '../lib/fctui/render.mjs';

const args = process.argv.slice(2);
const opt = (k, dflt) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const flag = (k) => args.includes(`--${k}`);

const st = { tab: TABS.some((t) => t.id === opt('tab')) ? opt('tab') : 'home', sel: 0, top: 0, open: false, filter: 'all', sort: 'status', q: '', search: false, auto: true, every: Number(opt('every', 15)) || 15, rows: 20, msg: '' };
const d = { err: {}, now: Date.now() };

if (flag('once')) {
  await refresh(d, { slow: true });
  const W = Number(opt('width', process.stdout.columns || 140)), H = Number(opt('height', 60));
  const lines = screen(d, st, W, H);
  while (lines.length && !lines.at(-3)?.trim()) lines.splice(lines.length - 3, 1); // drop blank fill before the footer
  process.stdout.write(lines.join('\n') + '\n');
  process.exit(0);
}

if (!process.stdin.isTTY) { console.error('fctui needs a terminal (or use --once)'); process.exit(2); }

const out = process.stdout;
let busy = false, lastBoard = 0, timer = null;
function draw() {
  const W = out.columns || 120, H = out.rows || 40;
  out.write('\x1b[H' + screen(d, st, W, H).map((l) => l + '\x1b[K').join('\n') + '\x1b[J');
}
async function load(slow = false) {
  if (busy) return;
  busy = true;
  try { await refresh(d, { slow: slow || Date.now() - lastBoard > 60_000, rpage: st.rpage || 1 }); if (d.boardAt) lastBoard = d.boardAt; } catch (e) { st.msg = `읽기 실패: ${e.message}`; }
  busy = false;
  draw();
}
function schedule() { clearInterval(timer); timer = st.auto ? setInterval(() => load(false), st.every * 1000) : null; }

function quit(code = 0) {
  clearInterval(timer);
  out.write('\x1b[?25h\x1b[?1049l');
  try { process.stdin.setRawMode(false); } catch { /* closed */ }
  process.exit(code);
}

const FILTERS = ['all', 'real', 'promising', 'watching', 'rejected'];
const SORTS = ['status', 'net', 'fwd', 'n'];
const tabIdx = () => TABS.findIndex((t) => t.id === st.tab);
const setTab = (id) => { st.tab = id; st.open = false; st.msg = ''; };

function key(k) {
  st.msg = '';
  if (st.search) {
    if (k === '\r' || k === '\n') st.search = false;
    else if (k === '\x1b') { st.search = false; st.q = ''; }
    else if (k === '\x7f' || k === '\b') st.q = [...st.q].slice(0, -1).join('');
    else if (k >= ' ' && !k.startsWith('\x1b')) st.q += k;
    st.sel = 0; st.top = 0;
    st.msg = st.search ? `찾기: ${st.q}▏ (Enter 확정, Esc 지움)` : '';
    return draw();
  }
  if (k === 'q' || k === '\x03') return quit(0);
  const t = TABS.find((x) => x.key === k);
  if (t) { setTab(t.id); return draw(); }
  if (k === '\x1b[C' || k === '\t' || k === 'l') { setTab(TABS[(tabIdx() + 1) % TABS.length].id); return draw(); }
  if (k === '\x1b[D' || k === '\x1b[Z' || k === 'h') { setTab(TABS[(tabIdx() + TABS.length - 1) % TABS.length].id); return draw(); }
  if (k === 'r') { st.msg = '새로고침 중…'; draw(); return load(true); }
  if (k === 'a') { st.auto = !st.auto; schedule(); st.msg = st.auto ? `자동 갱신 ${st.every}초` : '자동 갱신 멈춤'; return draw(); }
  if (st.tab === 'real' && (k === '[' || k === ']')) {
    const pages = d.trips?.pages || 1;
    st.rpage = Math.min(pages, Math.max(1, (st.rpage || 1) + (k === ']' ? 1 : -1)));
    st.msg = `거래내역 ${st.rpage}/${pages} 페이지`; draw(); return load(false);
  }
  if (st.tab === 'check' || st.tab === 'pos' || st.tab === 'journal' || st.tab === 'venue' || st.tab === 'real' || st.tab === 'money') {
    const kk = { pos: 'ptop', journal: 'jtop', venue: 'vtop', real: 'rtop', money: 'mtop' }[st.tab] || 'ctop';
    if (k === '\x1b[A' || k === 'k') st[kk] = Math.max(0, (st[kk] || 0) - 1);
    else if (k === '\x1b[B' || k === 'j') st[kk] = (st[kk] || 0) + 1;
    else if (k === '\x1b[5~') st[kk] = Math.max(0, (st[kk] || 0) - st.rows);
    else if (k === '\x1b[6~' || k === ' ') st[kk] = (st[kk] || 0) + st.rows;
    else if (k === 'g') st[kk] = 0;
    if (k !== '?') return draw();
  }
  if (st.tab === 'board') {
    const n = boardSort(d.board?.rows || [], st).length;
    const page = Math.max(1, st.rows - 4);
    if (k === '\x1b[A' || k === 'k') st.sel = Math.max(0, st.sel - 1);
    else if (k === '\x1b[B' || k === 'j') st.sel = Math.min(n - 1, st.sel + 1);
    else if (k === '\x1b[5~') st.sel = Math.max(0, st.sel - page);
    else if (k === '\x1b[6~' || k === ' ') st.sel = Math.min(n - 1, st.sel + page);
    else if (k === 'g') st.sel = 0;
    else if (k === 'G') st.sel = n - 1;
    else if (k === '\r' || k === '\n') st.open = !st.open;
    else if (k === '\x1b') { st.open = false; if (st.q) { st.q = ''; st.sel = 0; } }
    else if (k === 'f') { st.filter = FILTERS[(FILTERS.indexOf(st.filter) + 1) % FILTERS.length]; st.sel = 0; st.top = 0; }
    else if (k === 's') { st.sort = SORTS[(SORTS.indexOf(st.sort) + 1) % SORTS.length]; st.sel = 0; st.top = 0; }
    else if (k === '/') { st.search = true; st.q = ''; st.msg = '찾기: ▏ (Enter 확정, Esc 지움)'; }
    return draw();
  }
  if (k === '?') st.msg = '1~9·0·m 탭 · ←→ 탭 · r 새로고침 · a 자동 · 판정판에서 jk Enter f s / · 0 실거래에서 [ ] 페이지 · q 끝';
  draw();
}

// one read can carry several keys (fast typing, paste): split escape sequences from plain characters
function split(buf) {
  const s = buf.toString('utf8'), keys = [];
  for (let i = 0; i < s.length;) {
    if (s[i] === '\x1b') {
      const m = s.slice(i).match(/^\x1b\[[0-9;]*[A-Za-z~]/);
      if (m) { keys.push(m[0]); i += m[0].length; continue; }
      keys.push('\x1b'); i++; continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i)); keys.push(ch); i += ch.length;
  }
  return keys;
}

out.write('\x1b[?1049h\x1b[?25l');
process.stdin.setRawMode(true);
process.stdin.on('data', (b) => { for (const k of split(b)) key(k); });
out.on('resize', draw);
process.on('SIGTERM', () => quit(0));
process.on('uncaughtException', (e) => { out.write('\x1b[?25h\x1b[?1049l'); console.error(e); process.exit(1); });
d.err.api = null;
st.msg = '읽는 중…';
draw();
// first paint from the fast calls and files, then the board (it can take seconds when the lab is busy)
try { await refresh(d, { board: false }); st.msg = '판정판 읽는 중…'; } catch (e) { st.msg = `읽기 실패: ${e.message}`; }
draw();
await load(true);
if (st.msg === '판정판 읽는 중…') { st.msg = ''; draw(); }
schedule();
