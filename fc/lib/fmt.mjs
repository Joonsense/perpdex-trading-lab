// One number and date format for the whole site (owner 2026-10-08 [1/6] item 3).
// Pure functions, no DOM. scripts/build-tokens.mjs copies the body below the marker into the
// generated block of assets/swan.js (window.Swan.fmt), so pages, charts, canvas share pictures
// and the server OG renderers (import from here) print the same strings. Edit only this file.
//
// Rules
//   minus   U+2212 "−" everywhere (never ASCII "-"), "+" only where a sign is asked for (changes, PnL)
//   size    3 significant figures with a unit: $5.52B, $45.6K, $812, $8.40; −$1.2K (sign before $)
//   funding bp per hour, 3 significant figures, at most 3 decimals: 0.125, 1.25, 12.3 bp/h;
//           the year figure next to it = rate × 8,760, one decimal: "10.9% a year"
//   pct     fraction in, 2 decimals by default; signed on request
//   time    UTC only: "Oct 7, 05:34 UTC", date "Oct 7, 2026", short "Oct 7"; Korean view turns
//           these into "10월 7일 05:34 UTC" / "2026년 10월 7일" with koDates() (assets/i18n.js)
//   rates   APY = a compounded year (deposit sources state this); APR = a simple year (funding × 8,760, a net over a
//           window × 365 ÷ days). Never subtract one from the other: apyOf(apr, hours) puts an APR on the APY basis,
//           compounded once per `hours` (1 = hourly funding, 168 = a 7-day round trip, days × 24 = held to expiry).
//           earn() is the one formula for "what this rate pays on an amount over some days": APY compounds, APR does not;
//           apyOfGain() is its reverse (a dollar gain over some days back to an APY, e.g. after gas)
//   empty   "—" (callers put the reason in a title)
//   tone    "gain" (> 0), "loss" (< 0), "flat" (0 or empty): CSS classes .gain/.loss/.flat, colours
//           from lib/design-tokens.json (long = gain colour, short = loss colour)
// fmt:begin (everything from here to fmt:end is copied into swan.js; plain ES2017, no import/export inside)
const FMT = (function () {
  const MINUS = '−', DASH = '—';
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const ok = (n) => n != null && n !== '' && Number.isFinite(Number(n));
  const minus = (s) => String(s).replace(/^-/, MINUS);
  // decimals that give `sig` significant figures for |v|, capped at `max`
  function sigDp(v, sig, max) {
    const a = Math.abs(v);
    if (!a || a < 0.5 * Math.pow(10, -max)) return Math.min(max, sig - 1);   // rounds to 0: "0.00"
    const mag = Math.floor(Math.log10(a)) + 1;
    return Math.max(0, Math.min(max, sig - mag));
  }
  function fixed(v, dp) {
    let s = Math.abs(v).toFixed(dp);
    if (Number(s) === 0) s = (0).toFixed(dp);          // no "−0.00"
    return s;
  }
  // dp = the decimals the number is printed with: a value that prints as zero takes no sign ("−0.00%" and "+0.00%" read as
  // real moves; polish 2026-10-15). Without dp the old 6-decimal test stays (usd picks its decimals later).
  function signOf(v, always, dp) { const z = Number(fixed(v, dp != null ? dp : 6)) === 0; return v < 0 && !z ? MINUS : always && v > 0 && !(dp != null && z) ? '+' : ''; }
  function group(s) { const p = s.split('.'); p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ','); return p.join('.'); }

  // $5.52B · $45.6K · $812 · $8.40 · −$1.2K ; o.sign → "+$1.2K"; o.exact → "$1,234,567"
  function usd(n, o) {
    o = o || {};
    if (!ok(n)) return DASH;
    const v = Number(n), a = Math.abs(v), s = signOf(v, o.sign);
    if (o.exact) return s + '$' + group(fixed(v, o.digits != null ? o.digits : a >= 100 ? 0 : 2));
    const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (let i = 0; i < units.length; i++) {
      const [d, u] = units[i];
      if (a >= d * 0.9995) {
        let x = a / d, dp = sigDp(x, 3, 2);
        if (Number(x.toFixed(dp)) >= 1000 && i > 0) { x = a / units[i - 1][0]; dp = sigDp(x, 3, 2); return s + '$' + fixed(x, dp) + units[i - 1][1]; }
        return s + '$' + fixed(x, dp) + u;
      }
    }
    if (!a || a < 0.00005) return '$0';
    return s + '$' + fixed(a, a >= 100 ? 0 : a >= 1 ? 2 : sigDp(a, 2, 4));
  }
  // plain count / size with grouping: 95,621 · 1,234.5 (digits = max decimals)
  // o.fixed: always show `digits` decimals (ratios in one column: 0.70, 1.00)
  function num(n, digits, o) {
    if (!ok(n)) return DASH;
    const v = Number(n);
    const max = digits != null ? digits : 2;
    const s = v.toLocaleString('en-US', { maximumFractionDigits: max, minimumFractionDigits: o && o.fixed ? max : 0 });
    return minus(s);
  }
  // 1.23K / 4.5M for counts (no $)
  function compact(n) { const s = usd(n); return s === DASH ? s : s.replace('$', ''); }
  // fraction → "12.34%"; o.sign → "+12.34%"; o.digits
  function pct(x, o) {
    o = typeof o === 'number' ? { digits: o } : o || {};
    if (!ok(x)) return DASH;
    const v = Number(x) * 100;
    // a signed change is always two decimals (comfort 2026-10-14: one page showed +26%, +5.4% and −0.08% side by side)
    const dp = o.sign ? 2 : o.digits != null ? o.digits : 2;
    return signOf(v, o.sign, dp) + fixed(v, dp) + '%';
  }
  // percentage points from a fraction difference: "+1.5pp"
  function pp(x, o) {
    o = o || {};
    if (!ok(x)) return DASH;
    const v = Number(x) * 100;
    const dp = o.digits != null ? o.digits : 1;
    return signOf(v, o.sign !== false, dp) + fixed(v, dp) + 'pp';
  }
  // hourly funding rate (fraction per hour) → "0.125 bp/h"; o.sign for "+"; o.unit false → number only
  function bp(rate1h, o) {
    o = o || {};
    if (!ok(rate1h)) return DASH;
    const b = Number(rate1h) * 1e4;
    const dp = sigDp(b, 3, 3);
    const out = signOf(b, o.sign, dp) + fixed(b, dp);
    return o.unit === false ? out : out + ' bp/h';
  }
  // plain basis points (a cost, a spread), 3 significant figures, max 2 decimals: "4.50 bp"
  function bps(x, o) {
    o = o || {};
    if (!ok(x)) return DASH;
    const b = Number(x) * 1e4;
    const dp = o.digits != null ? o.digits : sigDp(b, 3, 2);
    return signOf(b, o.sign, dp) + fixed(b, dp) + ' bp';
  }
  // hourly funding → "10.9% a year"
  function apr(rate1h, o) {
    o = o || {};
    if (!ok(rate1h)) return DASH;
    const v = Number(rate1h) * 8760 * 100;
    return signOf(v, o.sign, 1) + fixed(v, 1) + '%' + (o.unit === false ? '' : ' a year');
  }
  function funding(rate1h, o) { return ok(rate1h) ? bp(rate1h, o) + ' (' + apr(rate1h, { sign: o && o.sign }) + ')' : DASH; }
  // rate math, percent in and out (4.5 = 4.5%). null when the input is missing or the year would wipe out the amount.
  const HOURS_YEAR = 8760;
  function apyOf(aprPct, hours) {
    if (!ok(aprPct)) return null;
    const h = ok(hours) && Number(hours) > 0 ? Number(hours) : HOURS_YEAR, per = Number(aprPct) / 100 * h / HOURS_YEAR;
    return per <= -1 ? null : (Math.pow(1 + per, HOURS_YEAR / h) - 1) * 100;
  }
  function aprOf(apyPct, hours) {
    if (!ok(apyPct) || Number(apyPct) <= -100) return null;
    const h = ok(hours) && Number(hours) > 0 ? Number(hours) : HOURS_YEAR;
    return (Math.pow(1 + Number(apyPct) / 100, h / HOURS_YEAR) - 1) * HOURS_YEAR / h * 100;
  }
  function earn(amount, ratePct, days, basis) {
    if (!ok(amount) || !ok(ratePct) || !ok(days)) return null;
    const a = Number(amount), r = Number(ratePct) / 100, d = Number(days);
    if (basis === 'apr') return a * r * d / 365;
    return r <= -1 ? null : a * (Math.pow(1 + r, d / 365) - 1);
  }
  // a DefiLlama pool's stated APY is its base APY (interest, compounds) plus its reward APY, which is the reward
  // campaign's APR as it stands (paid out in tokens, not compounded; measured against Merkl 2026-10-30, owner approved the
  // split): the base compounds, the reward part stays simple. No reward figure: the whole APY compounds, as before
  function earnPool(amount, apyPct, rewardPct, days) {
    if (!ok(rewardPct) || !(Number(rewardPct) > 0) || !ok(apyPct)) return earn(amount, apyPct, days);
    const b = earn(amount, Number(apyPct) - Number(rewardPct), days), w = earn(amount, rewardPct, days, 'apr');
    return b == null || w == null ? null : b + w;
  }
  // the reverse of earn(): a dollar gain on an amount over some days, as the APY that pays it (after gas, after costs).
  // null when the gain takes the whole amount or an input is missing
  function apyOfGain(gain, amount, days) {
    if (!ok(gain) || !ok(amount) || !ok(days) || !(Number(amount) > 0) || !(Number(days) > 0)) return null;
    const g = Number(gain) / Number(amount);
    return g <= -1 ? null : (Math.pow(1 + g, 365 / Number(days)) - 1) * 100;
  }
  function tone(n, eps) { if (!ok(n)) return 'flat'; const v = Number(n); return v > (eps || 0) ? 'gain' : v < -(eps || 0) ? 'loss' : 'flat'; }
  function side(dir) { return /^(long|buy|b)$/i.test(String(dir)) ? 'long' : /^(short|sell|a|s)$/i.test(String(dir)) ? 'short' : ''; }

  function toDate(d) { const t = d instanceof Date ? d : new Date(typeof d === 'number' && d < 1e12 ? d * 1000 : d); return Number.isFinite(t.getTime()) ? t : null; }
  const pad = (n) => (n < 10 ? '0' : '') + n;
  function hm(t) { return pad(t.getUTCHours()) + ':' + pad(t.getUTCMinutes()); }
  // "Oct 7" / "Oct 7, 2026"
  function date(d, o) { const t = toDate(d); if (!t) return DASH; return MON[t.getUTCMonth()] + ' ' + t.getUTCDate() + (o && o.year ? ', ' + t.getUTCFullYear() : ''); }
  // "Oct 7, 05:34 UTC"
  function time(d, o) { const t = toDate(d); if (!t) return DASH; return date(t, o) + ', ' + hm(t) + ' UTC'; }
  // "05:34 UTC"
  function clock(d) { const t = toDate(d); return t ? hm(t) + ' UTC' : DASH; }
  // "2026-10-07"
  function iso(d) { const t = toDate(d); return t ? t.toISOString().slice(0, 10) : DASH; }
  // Korean view: English month dates inside any text → Korean order. Times and UTC stay.
  // "Oct 7, 2026" → "2026년 10월 7일", "Oct 7, 05:34 UTC" → "10월 7일 05:34 UTC", "Oct 7" → "10월 7일"
  const MRE = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[  ](\\d{1,2})';
  function koDates(s) {
    if (!s || !/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[  ]\d/.test(s)) return s;
    const m = (k) => MON.indexOf(k) + 1;
    return String(s)
      .replace(new RegExp('\\b' + MRE + ',[  ](\\d{4})\\b', 'g'), (_, k, d, y) => y + '년 ' + m(k) + '월 ' + d + '일')
      .replace(new RegExp('\\b' + MRE + ',?([  ])(?=\\d{1,2}:\\d{2})', 'g'), (_, k, d, sp) => m(k) + '월 ' + d + '일' + sp)
      .replace(new RegExp('\\b' + MRE + '\\b', 'g'), (_, k, d) => m(k) + '월 ' + d + '일');
  }
  // Two-letter initials for a project without a logo (owner 2026-10-08: project logos are initials only).
  // Two words → their first letters ("Native Markets" → NM, "trade.xyz" → TX); one camel-case word → first
  // letter + next capital ("HyperLend" → HL); otherwise the first two letters ("Kinetiq" → KI).
  // A trailing "(…)" is not part of the name ("Valantis (stHYPE)" → VA).
  function initials(name) {
    const words = String(name || '').replace(/\([^)]*\)/g, ' ').split(/[^A-Za-z0-9]+/).filter(Boolean);
    if (!words.length) return '?';
    if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
    const w = words[0], cap = w.slice(1).search(/[A-Z]/);
    return (cap >= 0 ? w[0] + w[cap + 1] : w.slice(0, 2)).toUpperCase();
  }
  return { MINUS, DASH, usd, num, compact, pct, pp, bp, bps, apr, funding, apyOf, aprOf, earn, earnPool, apyOfGain, tone, side, date, time, clock, iso, koDates, initials, ok };
})();
// fmt:end
export default FMT;
export const { MINUS, DASH, usd, num, compact, pct, pp, bp, bps, apr, funding, apyOf, aprOf, earn, earnPool, apyOfGain, tone, side, date, time, clock, iso, koDates } = FMT;
