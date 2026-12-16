// ANSI text (stdin) -> standalone HTML page for README screenshots. Wide (Hangul/CJK) cells get a fixed 2ch box
// so columns line up the same way they do in a terminal.
import { readFileSync } from 'node:fs';
const title = process.argv[2] || 'terminal';
const src = readFileSync(0, 'utf8');
const BASE = ['#1d1f21', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#c8ccd4'];
const BRIGHT = ['#5c6370', '#ff7b86', '#b5e890', '#ffd68a', '#82c4ff', '#dc8cf0', '#7fd7e0', '#ffffff'];
function c256(n) {
  if (n < 8) return BASE[n]; if (n < 16) return BRIGHT[n - 8];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  n -= 16; const s = [0, 95, 135, 175, 215, 255]; return `rgb(${s[Math.floor(n / 36)]},${s[Math.floor(n / 6) % 6]},${s[n % 6]})`;
}
const wide = (cp) => (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6);
const esc = (ch) => ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch;
let st = {}; let out = ''; let open = false;
const style = () => {
  let fg = st.fg, bg = st.bg; if (st.inv) [fg, bg] = [bg || '#1d1f21', fg || '#c8ccd4'];
  const p = []; if (fg) p.push(`color:${fg}`); if (bg) p.push(`background:${bg}`); if (st.b) p.push('font-weight:700'); if (st.d) p.push('opacity:.6'); if (st.i) p.push('font-style:italic'); if (st.u) p.push('text-decoration:underline');
  return p.join(';');
};
const reopen = () => { if (open) out += '</span>'; const s = style(); open = !!s; if (s) out += `<span style="${s}">`; };
const re = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]/g;
let last = 0, m;
const text = (t) => { for (const ch of t) { const cp = ch.codePointAt(0); out += wide(cp) ? `<span class="w">${esc(ch)}</span>` : esc(ch); } };
while ((m = re.exec(src))) {
  text(src.slice(last, m.index)); last = re.lastIndex;
  if (m[1] === undefined) continue;
  const a = m[1] === '' ? [0] : m[1].split(';').map(Number);
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === 0) st = {}; else if (k === 1) st.b = 1; else if (k === 2) st.d = 1; else if (k === 3) st.i = 1; else if (k === 4) st.u = 1; else if (k === 7) st.inv = 1;
    else if (k === 22) { st.b = 0; st.d = 0; } else if (k === 23) st.i = 0; else if (k === 24) st.u = 0; else if (k === 27) st.inv = 0;
    else if (k >= 30 && k <= 37) st.fg = BASE[k - 30]; else if (k >= 90 && k <= 97) st.fg = BRIGHT[k - 90]; else if (k === 39) st.fg = null;
    else if (k >= 40 && k <= 47) st.bg = BASE[k - 40]; else if (k >= 100 && k <= 107) st.bg = BRIGHT[k - 100]; else if (k === 49) st.bg = null;
    else if (k === 38 || k === 48) { const key = k === 38 ? 'fg' : 'bg'; if (a[i + 1] === 5) { st[key] = c256(a[i + 2]); i += 2; } else if (a[i + 1] === 2) { st[key] = `rgb(${a[i + 2]},${a[i + 3]},${a[i + 4]})`; i += 4; } }
  }
  reopen();
}
text(src.slice(last)); if (open) out += '</span>';
process.stdout.write(`<!doctype html><meta charset="utf-8"><title>${title}</title><style>
html,body{margin:0;background:#16181c}
.t{display:inline-block;margin:18px;padding:16px 18px 18px;background:#1d1f21;color:#c8ccd4;border-radius:10px;box-shadow:0 8px 30px #0008;
font:13px/1.35 Menlo,'SF Mono',monospace;white-space:pre}
.bar{font:12px -apple-system,sans-serif;color:#7f848e;margin:-4px 0 10px}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px}
.w{display:inline-block;width:2ch;text-align:center;font-family:'Apple SD Gothic Neo',sans-serif;font-size:15.5px;line-height:1;vertical-align:-1px}
</style><div class="t"><div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span> ${title}</div>${out}</div>`);
