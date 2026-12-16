// News event tags as a FEATURE (owner 2026-11-21 step 3 "뉴스 이벤트 태그"). Deterministic headline rules, no LLM:
// the repo rule bans new periodic AI calls in operational collection, and a strategy never takes an LLM as the judge.
// A tag never opens or blocks a trade. scripts/fcnews/slice.mjs joins the tags onto paper trades after the fact so a
// later cell can be PRE REGISTERED on a tag that held up forward (the forward paper gate still decides).
//
// Source: Google News RSS search (public, free, no key), a few market wide queries every 15 minutes.
// Time: pub = the feed's pubDate; seen = when this collector first saw the item. A live engine only knows an item from
// seen on, so the join uses known_ts = seen, except the first run's backlog (backfill: true) which uses pub and is
// reference only.

// tag -> headline regex (case insensitive). Order is the display order. A headline can carry several tags.
export const TAG_RULES = Object.freeze([
  ['hack', /\b(hack(ed|er|ers)?|exploit(ed)?|drain(ed)?|stolen|breach|attacker)\b/i],
  ['liquidation', /\bliquidat(e|ed|es|ion|ions)\b/i],
  ['etf', /\bETFs?\b/i],
  ['macro', /\b(fed|fomc|powell|cpi|ppi|inflation|rate (cut|hike)s?|jobs report|payrolls?|tariffs?|treasury yields?|recession)\b/i],
  ['regulation', /\b(sec|cftc|lawsuit|sues?|sued|regulat\w*|bans?|banned|court|indict\w*|sanction\w*|crackdown)\b/i],
  ['outage', /\b(outage|halt(s|ed)?|suspend(s|ed)?|paused|downtime|offline)\b/i],
  ['listing', /\b(lists?|listing|listed|delist\w*)\b/i],
  ['unlock', /\b(unlocks?|token unlock)\b/i],
  ['whale', /\b(whales?|saylor|microstrategy|treasury (firm|company)|buys \$?\d)/i],
  ['crash', /\b(crash(es|ed)?|plunge[sd]?|tumble[sd]?|sell-?off|slump[sed]*|bloodbath|capitulat\w*|wipe[sd]? out)\b/i],
  ['rally', /\b(surge[sd]?|rall(y|ies|ied)|soar(s|ed)?|jumps?|record high|all-time high|ath)\b/i],
]);
export const TAGS = TAG_RULES.map(([t]) => t);

// coin -> name regex. Tickers alone are matched only for the ones that are not English words.
export const COIN_RULES = Object.freeze([
  ['BTC', /\b(bitcoin|btc)\b/i], ['ETH', /\b(ethereum|ether|eth)\b/i], ['SOL', /\b(solana|sol)\b/],
  ['XRP', /\b(xrp|ripple)\b/i], ['HYPE', /\b(hyperliquid|hype)\b/i], ['DOGE', /\b(dogecoin|doge)\b/i],
  ['BNB', /\b(bnb|binance coin)\b/i], ['ADA', /\b(cardano|ada)\b/], ['AVAX', /\b(avalanche|avax)\b/i],
  ['LINK', /\b(chainlink)\b/i], ['SUI', /\bsui\b/i], ['ZEC', /\b(zcash|zec)\b/i], ['LTC', /\b(litecoin|ltc)\b/i],
  ['TRX', /\b(tron|trx)\b/i], ['PUMP', /\bpump\.fun\b/i], ['ENA', /\b(ethena|ena)\b/],
]);

export const QUERIES = Object.freeze(['bitcoin', 'crypto market', 'crypto liquidations', 'ethereum', 'Fed crypto', 'crypto hack', 'Hyperliquid', 'solana', 'XRP']);

export function tagTitle(title) {
  const s = String(title || '');
  return { tags: TAG_RULES.filter(([, re]) => re.test(s)).map(([t]) => t), coins: COIN_RULES.filter(([, re]) => re.test(s)).map(([c]) => c) };
}

export const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const un = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

// Google News RSS -> [{title, src, pub (ms)}]; the trailing " - Source" is stripped from the title
export function parseRss(xml) {
  return [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const b = m[1];
    const raw = un((/<title>([\s\S]*?)<\/title>/.exec(b) || [])[1] || '');
    const src = un((/<source[^>]*>([\s\S]*?)<\/source>/.exec(b) || [])[1] || '');
    const pub = Date.parse((/<pubDate>([\s\S]*?)<\/pubDate>/.exec(b) || [])[1] || '');
    return { title: raw.replace(/\s+-\s+[^-]+$/, '').trim(), src, pub: Number.isNaN(pub) ? null : pub };
  }).filter((x) => x.title && x.pub);
}

// new items only: rows {pub, seen, title, src, tags, coins, backfill?}; known = normalized titles already stored
export function newRows(items, known, { now, backfill = false, maxAgeMs = 2 * 86400_000 } = {}) {
  const out = [];
  for (const it of items) {
    const k = normTitle(it.title);
    if (!k || known.has(k) || now - it.pub > maxAgeMs) continue;
    known.add(k);
    out.push({ pub: it.pub, seen: now, title: it.title, src: it.src, ...tagTitle(it.title), ...(backfill ? { backfill: true } : {}) });
  }
  return out;
}

export const knownTs = (r) => (r.backfill ? r.pub : r.seen);

// tags around one trade: items known in [ts_in - winS, ts_in] that name the trade's coin or no coin or BTC (market wide)
export function tagsAt(rows, coin, tsInS, winS = 3600) {
  const hi = tsInS * 1000, lo = hi - winS * 1000;
  const set = new Set();
  for (const r of rows) {
    const k = knownTs(r);
    if (k < lo || k > hi) continue;
    if (r.coins.length && !r.coins.includes(coin) && !r.coins.includes('BTC')) continue;
    for (const t of r.tags) set.add(t);
  }
  return [...set];
}
