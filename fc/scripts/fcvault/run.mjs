#!/usr/bin/env node
// Daily vault comparison and paper parking of idle venue balances.
//   node --env-file=.env scripts/fcvault/run.mjs            fetch, compare, step the paper ledger, write report
//   node --env-file=.env scripts/fcvault/run.mjs --dry      fetch and print the report, write nothing
//   --quiet                                                  no telegram (bad news only anyway)
// Outputs in FCOPP_DIR: vaults.json (latest table + choice), vaults.md, vault_snap.jsonl (one line per run),
// vault_park.json (paper ledger). Paper only: no deposit, no transfer.
import { fetchAll } from '../../lib/fcvault/fetch.mjs';
import { VAULTS, PARK, vaultRow, choose, newPark, stepPark, reportMd } from '../../lib/fcvault/vaults.mjs';
import { lock, fp, readJ, writeJ, appendL, readLedger } from '../../lib/fcopp/store.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import fs from 'node:fs';

const args = process.argv.slice(2);
const flag = (k) => args.includes(`--${k}`);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const SCENARIO = { extended: 3500, lighter: 3500 };   // place-1 plan (2026-11-18), shown for scale only

export function buildRows(src, now) {
  return Object.keys(VAULTS).map((k) => {
    const s = src[VAULTS[k].series || k];
    return s ? vaultRow(k, s, now) : null;
  }).filter(Boolean);
}

async function main() {
  const now = Date.now();
  const release = flag('dry') ? () => {} : lock('fcvault.lock');
  try {
    const { src, lit, errors } = await fetchAll(now);
    const rows = buildRows(src, now);
    const placement = readJ(fp('placement_paper.json')) || {};
    const balances = placement.venues || {};
    const book = flag('dry') ? newPark(now) : readLedger(fp('vault_park.json'), () => newPark(now));
    const choice = choose(rows, balances, lit, book.positions);
    const step = stepPark(book, rows, choice, now, PARK, lit);
    const rep = { t: now, park: PARK, rows, lit, choice: stripOpts(choice),
      scenario: { balances: SCENARIO, choice: stripOpts(choose(rows, SCENARIO, lit)) }, book, errors };
    const md = reportMd({ ...rep, choice, scenario: { balances: SCENARIO, choice: choose(rows, SCENARIO, lit) } });
    if (flag('dry')) { process.stdout.write(md); return; }

    const prev = readJ(fp('vaults.json'));
    writeJ(fp('vault_park.json'), book);
    writeJ(fp('vaults.json'), { ...rep, book: undefined, events: step.events, mark: step.mark });
    fs.writeFileSync(fp('vaults.md'), md);
    appendL(fp('vault_snap.jsonl'), { t: now, lit, errors, rows: rows.map((r) => ({ k: r.key, apr_use: r.apr_use, apr_7d: r.apr_7d, apr_30d: r.apr_30d,
      mdd_30d: r.mdd_30d, tvl: r.tvl_usd, idx: r.last_index, open: r.deposits_open, headline: r.headline_apr })) });
    for (const e of step.events) log(e);
    log(`mark value ${step.mark.value_usd.toFixed(2)} pnl ${step.mark.pnl_usd.toFixed(4)}; picks ${Object.values(choice).map((c) => `${c.venue}=${c.pick?.vault || 'none'}`).join(' ')}`);

    // bad news only: index drops, closed deposits, a source failing two runs in a row
    const bad = [...step.alerts];
    const prevErr = new Set((prev?.errors || []).map((e) => e.split(':')[0]));
    for (const e of errors) if (prevErr.has(e.split(':')[0])) bad.push(`수집 연속 실패 ${e}`);
    if (bad.length) {
      log(`alerts: ${bad.join(' | ')}`);
      if (!flag('quiet')) { try { await sendMessage(`[fcvault] ${bad.join('\n')}`); } catch (e) { log(`telegram failed: ${e.message}`); } }
    }
  } finally { release(); }
}
// keep vaults.json small: options keep only the numbers the table shows
const stripOpts = (choice) => Object.fromEntries(Object.entries(choice).map(([v, c]) => [v, { ...c,
  options: c.options.map(({ vault, apr_eff, risk_vol, gain_usd, move_usd, net_usd, breakeven_days, eligible, why_not }) => ({ vault, apr_eff, risk_vol, gain_usd, move_usd, net_usd, breakeven_days, eligible, why_not })) }]));

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
