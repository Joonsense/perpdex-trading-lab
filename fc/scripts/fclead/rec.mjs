// fclead rec (owner 2026-12-16 A ②): does a Binance move lead the funded venues? Public WebSockets only, no orders, no HL REST.
// Binance USDT perp bookTicker is the leader. When a Binance mid moves >= MOVE_BPS within WIN_MS, one event row records every
// funded venue's mid for the same coin at t0 and +1, +2, +5, +10 s (HL, Pacifica, Ondo by their own WS, Lighter and Extended
// from gaprec/tob.json). A follower that has not moved at t0 but moves the same way later is the lag we could trade.
// Caps: 7 days from the first start (then exit 0 and stay off), 40 MB of events, one event per coin per 15 s.
// launchd com.perpdexlab.fclead (own job). Report: node scripts/fclead/report.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const LEAD = Object.freeze({ version: 'll-1', move_bps: 8, win_ms: 2000, marks_s: [1, 2, 5, 10], cool_ms: 15_000, days: 7, max_mb: 40,
  coins: ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE', 'DOGE', 'SUI', 'ENA', 'BNB', 'LINK', 'AVAX', 'NEAR'] });
const DIR = path.join(os.homedir(), '.perpdex-lab/fcopp/lead');
const TOB = path.join(os.homedir(), '.perpdex-lab/fcopp/gaprec/tob.json');
const log = (s) => console.log(`${new Date().toISOString()} ${s}`);

// pure: did the leader move MOVE_BPS within WIN_MS? hist = [[ts, mid], ...] oldest first
export function moveOf(hist, now, L = LEAD) {
  if (!hist.length) return null;
  const cur = hist[hist.length - 1][1];
  for (const [ts, mid] of hist) {
    if (now - ts > L.win_ms) continue;
    const bps = ((cur - mid) / mid) * 1e4;
    if (Math.abs(bps) >= L.move_bps) return { bps: Math.round(bps * 10) / 10, side: Math.sign(bps) };
  }
  return null;
}

function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const META = path.join(DIR, 'meta.json');
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(META, 'utf8')); } catch {}
  if (!meta.start) { meta.start = Date.now(); fs.writeFileSync(META, JSON.stringify(meta)); }
  if (Date.now() - meta.start > LEAD.days * 86400e3) { log(`${LEAD.days} days done since ${new Date(meta.start).toISOString()}, off`); process.exit(0); }
  const mid = { binance: {}, hyperliquid: {}, pacifica: {}, ondo: {}, lighter: {}, extended: {} };
  const hist = {}, lastEv = {};
  const set = (v, c, b, a) => { if (b > 0 && a > b) mid[v][c] = { m: (b + a) / 2, ts: Date.now() }; };
  const sizeMb = () => fs.readdirSync(DIR).filter((f) => f.endsWith('.jsonl')).reduce((s, f) => s + fs.statSync(path.join(DIR, f)).size, 0) / 1e6;
  const snap = (c) => Object.fromEntries(Object.entries(mid).map(([v, q]) => [v, q[c] && Date.now() - q[c].ts < 5000 ? +q[c].m.toPrecision(8) : null]));

  function ws(name, url, onopen, onmsg) {
    let w, last = Date.now(), ping;
    const go = () => {
      try { w = new WebSocket(url); } catch (e) { log(`${name} ${e.message}`); return setTimeout(go, 10_000); }
      w.onopen = () => { last = Date.now(); onopen(w); ping = setInterval(() => { try { if (name !== 'binance') w.send(JSON.stringify(name === 'hyperliquid' ? { method: 'ping' } : name === 'pacifica' ? { method: 'ping' } : { op: 'ping' })); } catch {} }, 20_000); log(`${name} up`); };
      w.onmessage = (e) => { last = Date.now(); let m; try { m = JSON.parse(e.data); } catch { return; } onmsg(m); };
      w.onerror = () => {};
      w.onclose = () => { clearInterval(ping); setTimeout(go, 5000); };
    };
    go();
    setInterval(() => { if (Date.now() - last > 60_000) { log(`${name} silent, reconnect`); last = Date.now(); try { w.close(); } catch {} } }, 15_000).unref();
  }
  const C = LEAD.coins;
  ws('binance', `wss://fstream.binance.com/stream?streams=${C.map((c) => `${c.toLowerCase()}usdt@bookTicker`).join('/')}`, () => {}, (m) => {
    const d = m.data; if (!d?.s) return; const c = d.s.replace(/USDT$/, ''); set('binance', c, +d.b, +d.a);
    const T = Date.now(), h = hist[c] || (hist[c] = []); h.push([T, mid.binance[c]?.m]); while (h.length && T - h[0][0] > LEAD.win_ms) h.shift();
    const mv = moveOf(h, T); if (!mv || T - (lastEv[c] || 0) < LEAD.cool_ms) return;
    lastEv[c] = T; h.length = 0;
    const ev = { v: LEAD.version, at: T, coin: c, bps: mv.bps, side: mv.side, t0: snap(c), marks: {} };
    for (const s of LEAD.marks_s) setTimeout(() => {
      ev.marks[s] = snap(c);
      if (s === LEAD.marks_s[LEAD.marks_s.length - 1]) {
        if (sizeMb() > LEAD.max_mb) { log(`cap ${LEAD.max_mb} MB reached, off`); process.exit(0); }
        fs.appendFileSync(path.join(DIR, `events-${new Date(T).toISOString().slice(0, 10)}.jsonl`), JSON.stringify(ev) + '\n');
      }
    }, s * 1000);
  });
  ws('hyperliquid', 'wss://api.hyperliquid.xyz/ws', (w) => { for (const c of C) w.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'bbo', coin: c } })); }, (m) => {
    if (m.channel !== 'bbo' || !m.data?.bbo) return; const [b, a] = m.data.bbo; if (b && a) set('hyperliquid', m.data.coin, +b.px, +a.px);
  });
  ws('pacifica', 'wss://ws.pacifica.fi/ws', (w) => { for (const c of C) w.send(JSON.stringify({ method: 'subscribe', params: { source: 'bbo', symbol: c } })); }, (m) => {
    if (m.channel === 'bbo' && m.data?.s) set('pacifica', m.data.s, +m.data.b, +m.data.a);
  });
  // Ondo rejects the whole subscribe when one market is not listed: subscribe only the listed ones
  let ondoMk = C.map((c) => `${c}-USD.P`);
  fetch('https://api.ondoperps.xyz/v1/markets', { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).then((j) => {
    const L = new Set((j.result?.perps?.tradingPairs || j.result?.tradingPairs || []).filter((p) => !p.disabled).map((p) => p.market));
    if (L.size) ondoMk = ondoMk.filter((m) => L.has(m));
  }).catch(() => {}).finally(() => ws('ondo', 'wss://api.ondoperps.xyz/ws', (w) => w.send(JSON.stringify({ op: 'subscribe', channel: 'topOfBooksPerps', markets: ondoMk })), (m) => {
    if (m.type !== 'update' || m.channel !== 'topOfBooksPerps') return;
    for (const d of [].concat(m.data || [])) set('ondo', String(d.market).replace(/-USD\.P$/, ''), +d.bids?.[0]?.[0], +d.asks?.[0]?.[0]);
  }));
  setInterval(() => {   // Lighter, Extended: the recorder already streams them into tob.json each second
    try { const t = JSON.parse(fs.readFileSync(TOB, 'utf8')); for (const c of C) for (const v of ['lighter', 'extended']) { const x = t.q?.[c]?.[v]; if (x && Date.now() - x.ts < 5000) mid[v][c] = { m: (x.bid + x.ask) / 2, ts: x.ts }; } } catch {}
  }, 500).unref();
  setInterval(() => { if (Date.now() - meta.start > LEAD.days * 86400e3) { log('7 days done, off'); process.exit(0); } }, 3600e3).unref();
  setInterval(() => log(`feeds ${Object.entries(mid).map(([v, q]) => `${v}=${Object.values(q).filter((x) => Date.now() - x.ts < 5000).length}`).join(' ')}`), 600e3).unref();
  if (process.env.FCLEAD_PROBE) setTimeout(() => { log(`probe feeds ${Object.entries(mid).map(([v, q]) => `${v}=${Object.keys(q).length}`).join(' ')}`); process.exit(0); }, 12_000);
  log(`start ${LEAD.version}: ${C.length} coins, move ${LEAD.move_bps}bp in ${LEAD.win_ms}ms`);
}
if (import.meta.url === `file://${process.argv[1]}`) main();
