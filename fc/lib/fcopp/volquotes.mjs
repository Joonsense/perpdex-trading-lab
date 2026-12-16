// Quotes and funding for the vf books (Pacifica + Ondo), shared by the paper runner (scripts/fcopp/volfarm.mjs) and the
// live runner (scripts/fcopp/volfarm-live.mjs). Public keyless reads only. Moved from scripts/fcopp/volfarm.mjs 2026-11-30.
import { pacificaSpread } from '../venues.mjs';

// one WebSocket snapshot of Ondo top of book: {coin: {bid, ask}}
export async function ondoTops(coins, ms = 8000) {
  const want = new Map(coins.map((c) => [`${c}-USD.P`, c])), out = {};
  await new Promise((res) => {
    const ws = new WebSocket('wss://api.ondoperps.xyz/ws');
    const done = () => { clearTimeout(t); try { ws.close(); } catch {} res(); };
    const t = setTimeout(done, ms);
    ws.onopen = () => ws.send(JSON.stringify({ op: 'subscribe', channel: 'topOfBooksPerps', markets: [...want.keys()] }));
    ws.onerror = done;
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type !== 'update' || m.channel !== 'topOfBooksPerps') return;
      for (const d of [].concat(m.data || [])) {
        const c = want.get(d.market), b = Number(d.bids?.[0]?.[0]), a = Number(d.asks?.[0]?.[0]);
        if (c && b > 0 && a > 0) out[c] = { bid: b, ask: a };
      }
      if (Object.keys(out).length === want.size) done();
    };
  });
  return out;
}

// {pacifica:{coin:{bid,ask}}, ondo:{...}, funding:{pacifica:{coin: rate/h}, ondo:{...}}}; longs pay a positive rate
export async function readVfQuotes(coins) {
  const quotes = { pacifica: {}, ondo: await ondoTops(coins) };
  for (const c of coins) {
    try { const q = await pacificaSpread(c); if (q.bid > 0 && q.ask > 0) quotes.pacifica[c] = { bid: q.bid, ask: q.ask }; } catch {}
  }
  quotes.funding = { pacifica: {}, ondo: {} };
  try {
    const pj = await (await fetch('https://api.pacifica.fi/api/v1/info/prices', { signal: AbortSignal.timeout(8000) })).json();
    for (const c of coins) { const f = Number(pj.data?.find((x) => x.symbol === c)?.funding); if (Number.isFinite(f)) quotes.funding.pacifica[c] = f; }
  } catch {}
  for (const c of coins) {
    try {
      const oj = await (await fetch(`https://api.ondoperps.xyz/v1/perps/funding_rates?market=${c}-USD.P`, { signal: AbortSignal.timeout(8000) })).json();
      const f = Number(oj.result?.rate); if (Number.isFinite(f)) quotes.funding.ondo[c] = f;
    } catch {}
  }
  return quotes;
}
