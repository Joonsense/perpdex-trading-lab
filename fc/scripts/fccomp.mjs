#!/usr/bin/env node
// Trading competition registry and dedicated bots (lib/fccomp). Paper by default; no keys read unless a bot is dry or
// live, and live needs the owner's own words and a date on that bot.
//   node scripts/fccomp.mjs list
//   node scripts/fccomp.mjs add '<json>' | --file f.json      register or replace a contest (validated)
//   node scripts/fccomp.mjs plan [id]                         cost per $ volume from live books, verdict 참가·조건부·불참
//   node scripts/fccomp.mjs bot <id> --sym BTC [--mode paper|dry] [--leg 25 --hold 5 --max-volume 2000 --max-loss 5]
//   node scripts/fccomp.mjs mode <id> off|paper|dry            change a bot's mode
//   node scripts/fccomp.mjs mode <id> live --approve "<운영자 원문>" --at 2026-11-19
//   node scripts/fccomp.mjs run [--once]                      one tick for every bot (launchd com.perpdexlab.fccomp-run, 60s)
//   node scripts/fccomp.mjs status | stop ["why"] | resume
// Files: $FCOPP_DIR/comps/{registry.json, bots/<id>.json, journal.jsonl, STOP}.
import fs from 'node:fs';
import { fp, readJ, writeJ, appendL, lock } from '../lib/fcopp/store.mjs';
import { sidecar } from '../lib/fcopp/exec.mjs';
import { validateComp, compStatus, planComp, newBot, setBotMode, effectiveMode, stepBot, botSummary } from '../lib/fccomp/comp.mjs';
import { quotes, signable, known } from '../lib/fccomp/venues.mjs';

const D = (...a) => fp('comps', ...a);
const REG = D('registry.json'), STOP = D('STOP'), JOURNAL = D('journal.jsonl');
const argv = process.argv.slice(2);
const opt = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const reg = () => readJ(REG, { comps: {} }) || { comps: {} };
const botFile = (id) => D('bots', `${id}.json`);
const bots = () => { try { return fs.readdirSync(D('bots')).filter((f) => f.endsWith('.json')).map((f) => readJ(D('bots', f))).filter(Boolean); } catch { return []; } };
const die = (m) => { console.error(m); process.exit(1); };
fs.mkdirSync(D('bots'), { recursive: true });

async function spreadsFor(c, sym) {
  const want = { [c.venue]: [sym] };
  if (c.hedge_venue) want[c.hedge_venue] = [sym];
  const { quotes: q, errors } = await quotes(want, { onDemand: true });
  const sp = (v) => { const x = q[v]?.[sym]; return x ? (x.ask - x.bid) / ((x.ask + x.bid) / 2) * 1e4 : null; };
  return { comp: sp(c.venue), hedge: c.hedge_venue ? sp(c.hedge_venue) : null, errors };
}

async function tick() {
  const all = bots().filter((b) => b.mode !== 'off');
  if (!all.length) return console.log('no active bots');
  const R = reg().comps, stopFile = fs.existsSync(STOP), now = Date.now();
  const want = {};
  for (const b of all) { const c = R[b.comp_id]; if (!c) continue; for (const v of [c.venue, c.hedge_venue].filter(Boolean)) (want[v] ||= new Set()).add(b.sym); }
  const { quotes: q, errors } = await quotes(Object.fromEntries(Object.entries(want).map(([v, s]) => [v, [...s]])));
  for (const b of all) {
    const c = R[b.comp_id];
    if (!c) { console.log(`${b.comp_id}: contest not in registry, skipped`); continue; }
    const em = effectiveMode(b, { stopFile, signable: signable(c.venue) && signable(c.hedge_venue || '') });
    let specs = null;
    if (em.mode === 'dry' || em.mode === 'live') {
      specs = {};
      for (const v of [c.venue, c.hedge_venue]) {
        const vs = q[v]?.[b.sym]?.venue_symbol || b.sym;
        const r = await sidecar({ cmd: 'markets', venue: v, syms: [vs] }, { live: false });
        if (r?.ok && r.result?.[vs]) specs[v] = r.result[vs];
      }
    }
    const { bot, ev } = await stepBot({ bot: b, comp: c, quotes: q, now, mode: em.mode, call: sidecar, specs });
    if (em.why) ev.mode_note = em.why;
    if (errors.length) ev.quote_errors = errors.slice(0, 5);
    writeJ(botFile(b.comp_id), bot);
    if (ev.opened || ev.closed.length || ev.errors.length) appendL(JOURNAL, { bot: b.comp_id, ...ev });
    const s = botSummary(bot);
    console.log(`${b.comp_id} ${b.sym} ${em.mode}${em.why ? ` (${em.why})` : ''}: ${ev.opened ? `open #${ev.opened.id} ${ev.opened.side}` : ev.skip || ''}${ev.closed.length ? ` closed ${ev.closed.length}` : ''} | vol $${s.volume_usd} pnl $${s.pnl_usd}${ev.errors.length ? ` | ERR ${ev.errors.join('; ')}` : ''}`);
  }
}

const cmd = argv[0];
if (cmd === 'list') {
  const now = Date.now();
  for (const c of Object.values(reg().comps)) console.log(`${c.id}\t${c.venue}${c.hedge_venue ? `→헤지 ${c.hedge_venue}` : ''}\t${compStatus(c, now)}\t${c.metric}\t${c.symbols.join(',')}\t${c.start.slice(0, 10)}~${c.end.slice(0, 10)}\t${c.name}`);
  if (!Object.keys(reg().comps).length) console.log('no contests registered');
} else if (cmd === 'add') {
  const raw = opt('--file') ? fs.readFileSync(opt('--file'), 'utf8') : argv[1];
  let c; try { c = JSON.parse(raw); } catch (e) { die(`bad json: ${e.message}`); }
  const e = validateComp(c);
  if (!known(c.venue)) e.push(`venue ${c.venue}: no adapter in lib/fccomp/venues.mjs`);
  if (c.hedge_venue && !known(c.hedge_venue)) e.push(`hedge_venue ${c.hedge_venue}: no adapter`);
  if (e.length) die(`refused:\n- ${e.join('\n- ')}`);
  const r = reg(); r.comps[c.id] = { ...c, added_at: new Date().toISOString() }; writeJ(REG, r);
  console.log(`registered ${c.id} (${compStatus(c, Date.now())}); orders: ${signable(c.venue) ? 'sidecar' : 'paper only'} on ${c.venue}${c.hedge_venue ? `, ${signable(c.hedge_venue) ? 'sidecar' : 'paper only'} on ${c.hedge_venue}` : ''}`);
} else if (cmd === 'plan') {
  const R = reg().comps, ids = argv[1] ? [argv[1]] : Object.keys(R);
  for (const id of ids) {
    const c = R[id]; if (!c) { console.log(`${id}: not registered`); continue; }
    const sym = opt('--sym') || (c.symbols.includes('*') ? 'BTC' : c.symbols[0]);
    const sp = c.metric === 'volume' && c.hedge_venue ? await spreadsFor(c, sym) : null;
    const p = planComp(c, { spreads: sp, budget: readJ(botFile(id))?.limits });
    console.log(`${id} [${sym}] ${p.verdict}: ${p.why}${p.cost_bps != null ? ` | 비용 ${p.cost_bps}bp/거래량` : ''}${sp?.errors?.length ? ` | ${sp.errors.join('; ')}` : ''}`);
  }
} else if (cmd === 'bot') {
  const c = reg().comps[argv[1]]; if (!c) die(`${argv[1]}: not registered`);
  if (fs.existsSync(botFile(c.id)) && !argv.includes('--replace')) die(`${c.id}: bot exists (--replace to reset its ledger)`);
  const lim = {};
  for (const [k, f] of [['leg_usd', '--leg'], ['hold_min', '--hold'], ['max_volume_usd', '--max-volume'], ['max_loss_usd', '--max-loss'], ['max_open', '--max-open']]) if (opt(f) != null) lim[k] = Number(opt(f));
  const b = newBot(c, { sym: opt('--sym') || c.symbols[0], mode: opt('--mode', 'paper'), limits: lim });
  writeJ(botFile(c.id), b);
  console.log(`bot ${c.id} ${b.sym} ${b.mode}, limits ${JSON.stringify(b.limits)}; starts on the next run tick (or: node scripts/fccomp.mjs run --once)`);
} else if (cmd === 'mode') {
  const b = readJ(botFile(argv[1])); if (!b) die(`${argv[1]}: no bot`);
  const approval = argv[2] === 'live' ? { approved_by_owner: opt('--approve'), approved_at: opt('--at') } : null;
  try { writeJ(botFile(argv[1]), setBotMode(b, argv[2], approval)); } catch (e) { die(e.message); }
  console.log(`${argv[1]} -> ${argv[2]}`);
} else if (cmd === 'run') {
  const l = lock('comps.lock'); if (!l) die('another run holds the lock');
  try { await tick(); } finally { l(); }
} else if (cmd === 'status') {
  console.log(fs.existsSync(STOP) ? `STOP: ${fs.readFileSync(STOP, 'utf8').trim()}` : 'running (no STOP)');
  for (const b of bots()) console.log(JSON.stringify(botSummary(b)));
} else if (cmd === 'stop') {
  fs.writeFileSync(STOP, `${new Date().toISOString()} ${argv[1] || 'manual'}\n`); console.log('STOP written: every bot runs off (open cycles stay; close by hand or resume)');
} else if (cmd === 'resume') {
  fs.rmSync(STOP, { force: true }); console.log('STOP removed');
} else {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 13).join('\n'));
}
