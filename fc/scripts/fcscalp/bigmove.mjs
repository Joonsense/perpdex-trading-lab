#!/usr/bin/env node
// Big move and big win recorder (owner 2026-11-22, lib/fcscalp/bigmove.mjs). REFERENCE ONLY, never promotes or blocks.
//   node scripts/fcscalp/bigmove.mjs          forward: HL 1m bars (scalp/b1m) since the last run, launchd every 15 min
//   node scripts/fcscalp/bigmove.mjs --hist   once: the Binance second tape days (scalp/hist/sec) -> hist-report.*
// Output FCOPP_DIR/scalp/bigmove/: moves.jsonl, wins.jsonl (append only), state.json (cursor, forward lift tally, today),
// report.json and report.md. No HL call, no order, no Telegram (the daily brief reads state.json).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { FCOPP_DIR } from '../../lib/fcopp/config.mjs';
import { SCALP, readTrades } from '../../lib/fcscalp/store.mjs';
import { BIG, seriesOf, scanCoin, bigWins, makeLift } from '../../lib/fcscalp/bigmove.mjs';

const OUT = path.join(SCALP, 'bigmove');
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const append = (f, rows) => { if (rows.length) fs.appendFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); };
const writeAtomic = (f, s) => { fs.writeFileSync(f + '.tmp', s); fs.renameSync(f + '.tmp', f); };
const month = (s) => new Date(s * 1000).toISOString().slice(0, 7);
const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
const iso = (s) => new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ');

// 1m rows from the last `hours` (the b1m month files of that span)
export function readMinutes(nowS, hours) {
  const from = nowS - hours * 3600;
  return [...new Set([month(from), month(nowS)])].flatMap((m) => lines(path.join(SCALP, 'b1m', `${m}.jsonl`))).filter((r) => r.t >= from);
}

const winKey = (w) => `${w.src}|${w.coin}|${w.t}|${w.side}`;

export function forward({ nowS = Math.floor(Date.now() / 1000), x = BIG } = {}) {
  fs.mkdirSync(OUT, { recursive: true });
  const st = readJ(path.join(OUT, 'state.json'), {}) || {};
  const series = seriesOf(readMinutes(nowS, 30));
  const to = nowS - (x.win_m + 1) * 60;                       // the outcome window must be complete
  const from = (st.last_t ?? to - 6 * 3600) + 1;              // first run: the last 6 h
  const lift = makeLift(st.lift);
  const quiet = st.quiet || {};
  const moves = [];
  for (const [coin, a] of Object.entries(series)) {
    const mv = scanCoin(coin, a, series.BTC, { from, to, x, quietUntil: quiet[coin] ?? -Infinity, onMinute: (f, big, dir, ret) => lift.add(f, big, dir, ret) });
    if (mv.length) quiet[coin] = mv.at(-1).t + x.cool_m * 60;
    moves.push(...mv);
  }
  moves.sort((a, b) => a.t - b.t);
  append(path.join(OUT, 'moves.jsonl'), moves);

  // big wins: closed paper trades and live closes of the last 2 days, each once
  const seen = new Set(st.win_keys || []);
  const live = lines(path.join(FCOPP_DIR, 'dir_trades.jsonl')).filter((r) => r.kind === 'close' && r.mode === 'live' && r.at >= (nowS - 2 * 86400) * 1000);
  const paper = readTrades(nowS, 2);
  const wins = bigWins([...paper, ...live], series, x).filter((w) => !seen.has(winKey(w)));
  for (const w of wins) seen.add(winKey(w));
  append(path.join(OUT, 'wins.jsonl'), wins);

  const today = day(nowS);
  const allMoves = lines(path.join(OUT, 'moves.jsonl')), allWins = lines(path.join(OUT, 'wins.jsonl'));
  const tm = allMoves.filter((m) => day(m.t) === today), tw = allWins.filter((w) => day(w.t) === today);
  const best = tm.reduce((b, m) => (!b || Math.max(m.up, -m.dn) > Math.max(b.up, -b.dn) ? m : b), null);
  const tab = lift.table({ minN: 200 });
  const next = {
    at: new Date(nowS * 1000).toISOString(), note: 'reference only: never promotes, sizes or blocks', last_t: Math.max(st.last_t ?? 0, to),
    quiet, lift: lift.dump(), win_keys: [...seen].slice(-5000),
    counts: { moves: allMoves.length, wins: allWins.length },
    today: { day: today, moves: tm.length, wins: tw.length, best: best ? { coin: best.coin, dir: best.dir, up: best.up, dn: best.dn, t: best.t } : null },
    lift_top: tab.rows.filter((r) => r.lift >= 1.5 && r.big >= 5).slice(0, 5),
    base_pct: tab.base_pct, minutes: tab.minutes,
  };
  writeAtomic(path.join(OUT, 'state.json'), JSON.stringify(next));
  writeReport({ tab, moves: allMoves, wins: allWins, file: 'report', title: 'HL forward (1m bars, since the recorder started)' });
  return { added_moves: moves.length, added_wins: wins.length, scanned_to: iso(to), state: next };
}

function md(rows, cols) {
  return [`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${cols.map((c) => r[c] ?? '·').join(' | ')} |`)].join('\n');
}

// mean feature of a set of records (big moves or big wins) next to the base, so "what is different before them" reads at a glance
function featMeans(recs) {
  const keys = ['ret5', 'ret60', 'vol60', 'volx', 'imb5', 'big5', 'spr', 'btc15', 'btc60'];
  const o = { n: recs.length };
  for (const k of keys) { const v = recs.map((r) => r.f?.[k]).filter((y) => y != null); o[k] = v.length ? Math.round(10 * v.reduce((s, y) => s + y, 0) / v.length) / 10 : null; }
  return o;
}

function writeReport({ tab, moves, wins, file, title }) {
  const up = moves.filter((m) => m.dir > 0), dn = moves.filter((m) => m.dir < 0);
  const rep = { at: new Date().toISOString(), title, note: 'reference only', rule: BIG, lift: tab, moves: moves.length, wins: wins.length, means: { up: featMeans(up), down: featMeans(dn), wins: featMeans(wins) }, recent_moves: moves.slice(-30), recent_wins: wins.slice(-30) };
  writeAtomic(path.join(OUT, `${file}.json`), JSON.stringify(rep, null, 1));
  const out = [
    `# big moves and big wins (reference only)`, '', `${rep.at} · ${title}`, '',
    `rule: move = next ${BIG.win_m}m high or low >= ${BIG.move_bps}bp from the close (one per ${BIG.cool_m}m per coin); win = trade bps >= ${BIG.win_bps}`, '',
    `coin minutes ${tab.minutes} · big ${tab.big} · base ${tab.base_pct}% · moves ${moves.length} (up ${up.length} down ${dn.length}) · wins ${wins.length}`, '',
    '## what comes before a big move (lift = P(big | bucket) / base, n >= 200)', '',
    md(tab.rows.slice(0, 25), ['feat', 'bucket', 'n', 'big', 'p_pct', 'lift', 'up_pct', 'ret_w']), '',
    '## feature means before', '',
    md([{ set: 'every minute', ...tab.means }, { set: 'up moves', ...rep.means.up }, { set: 'down moves', ...rep.means.down }, { set: 'big wins', ...rep.means.wins }], ['set', 'n', 'ret5', 'ret60', 'vol60', 'volx', 'imb5', 'big5', 'spr', 'btc15', 'btc60']), '',
    '## recent big moves', '',
    md(moves.slice(-15).reverse().map((m) => ({ time: iso(m.t), coin: m.coin, dir: m.dir > 0 ? 'up' : 'down', up: m.up, dn: m.dn, min_to: m.min_to, ret60: m.ret60, volx: m.f?.volx, imb5: m.f?.imb5, ret60_before: m.f?.ret60 })), ['time', 'coin', 'dir', 'up', 'dn', 'min_to', 'ret60', 'volx', 'imb5', 'ret60_before']), '',
    '## recent big wins', '',
    md([...wins].sort((p, q) => p.t - q.t).slice(-15).reverse().map((w) => ({ time: iso(w.t), src: w.src, coin: w.coin, side: w.side, bps: w.bps, cell: w.cell, cells: w.cells?.length ?? 1, why: w.why, volx: w.f?.volx, imb5: w.f?.imb5 })), ['time', 'src', 'coin', 'side', 'bps', 'cell', 'cells', 'why', 'volx', 'imb5']), '',
  ];
  writeAtomic(path.join(OUT, `${file}.md`), out.join('\n'));
}

// Binance second tape [sec, last, buy, sell, n, big] -> 1m rows of one coin (no quotes: spr null)
export function minutesOfSec(recs) {
  const m = new Map();
  for (const [s, px, buy, sell, , big] of recs) {
    const t = Math.floor(s / 60) * 60;
    const b = m.get(t);
    if (!b) m.set(t, { t, o: px, h: px, l: px, c: px, spr: null, buy, sell, big });
    else { b.h = Math.max(b.h, px); b.l = Math.min(b.l, px); b.c = px; b.buy += buy; b.sell += sell; b.big += big; }
  }
  return [...m.values()].sort((a, b) => a.t - b.t);
}

export function hist({ x = BIG } = {}) {
  fs.mkdirSync(OUT, { recursive: true });
  const dir = path.join(SCALP, 'hist', 'sec');
  const lift = makeLift();
  const moves = [];
  for (const d of fs.readdirSync(dir).sort()) {
    const coins = fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith('.json.gz')).map((f) => f.slice(0, -8));
    const load = (c) => minutesOfSec(JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, d, `${c}.json.gz`))).toString()));
    const btc = coins.includes('BTC') ? load('BTC') : null;
    for (const c of coins) moves.push(...scanCoin(c, c === 'BTC' ? btc : load(c), btc, { x, onMinute: (f, big, dir, ret) => lift.add(f, big, dir, ret) }).map((m) => ({ ...m, day: d })));
    process.stdout.write(`${d} moves ${moves.length}\r`);
  }
  fs.writeFileSync(path.join(OUT, 'hist-moves.jsonl'), moves.map((m) => JSON.stringify(m)).join('\n') + '\n');
  const tab = lift.table({ minN: 500 });
  writeReport({ tab, moves, wins: [], file: 'hist-report', title: `Binance second tape, ${fs.readdirSync(dir).length} days (reference only, a different venue and no quotes)` });
  return { moves: moves.length, tab };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--hist')) {
    const r = hist();
    console.log(`\nhist moves ${r.moves} · minutes ${r.tab.minutes} · base ${r.tab.base_pct}%`);
    for (const row of r.tab.rows.slice(0, 12)) console.log(`${row.feat.padEnd(6)} ${row.bucket.padEnd(12)} n ${String(row.n).padStart(7)} big ${String(row.big).padStart(5)} lift ${row.lift} up ${row.up_pct}% ret15 ${row.ret_w}bp`);
  } else {
    const r = forward();
    console.log(`${new Date().toISOString()} bigmove +${r.added_moves} moves +${r.added_wins} wins to ${r.scanned_to} · total ${r.state.counts.moves}/${r.state.counts.wins}`);
  }
}
