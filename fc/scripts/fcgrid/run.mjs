#!/usr/bin/env node
// fcgrid: honest grid paper engine. PAPER ONLY: no keys, no signing, no order endpoints anywhere in lib/fcgrid.
//
//   node scripts/fcgrid/run.mjs replay  [--coins BTC,ETH] [--venues hyperliquid,bybit,binance] [--lag 0]
//   node scripts/fcgrid/run.mjs forward                      one hourly step of the live paper grid (then rewrites report.md)
//   launchd: scripts/fcgrid/com.perpdexlab.fcgrid-forward.plist, hourly at :25 (after the fcopp :20 live book snapshot)
//   node scripts/fcgrid/run.mjs report                       rewrite report.md from the last replay + forward ledger
//
// Output: FCGRID_DIR (default ~/.perpdex-lab/fcgrid): replay.json, forward.json, forward.jsonl, report.md

import fs from 'node:fs';
import path from 'node:path';
import { runBot, signalsFor } from '../../lib/fcgrid/backtest.mjs';
import { render } from '../../lib/fcgrid/report.mjs';
import { STRATEGIES } from '../../lib/fcgrid/strategies.mjs';
import { FCGRID_DIR, forwardStep, forwardSummary, readState, latestBbo } from '../../lib/fcgrid/forward.mjs';
import { obsRun, obsSummary, obsMarkdown, readObs } from '../../lib/fcgrid/obs_prem.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || 'replay';
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
fs.mkdirSync(FCGRID_DIR, { recursive: true });
const out = (f) => path.join(FCGRID_DIR, f);

function replay() {
  const strategyId = opt('strategy', 'funding_extreme_hl');
  const coins = opt('coins', 'BTC,ETH').split(',');
  const venues = opt('venues', 'hyperliquid,bybit,binance').split(',');
  const lag = Number(opt('lag', '0'));
  const rows = [];
  for (const coin of coins) {
    const st = STRATEGIES[strategyId];
    const params = { ...st.params, entry_lag_h: lag };
    const sig = signalsFor(coin, { ...st, params });
    for (const venue of venues) rows.push(runBot({ strategyId, venue, coin, params, signals: sig }));
  }
  const slim = rows.map(({ trades, ...r }) => ({ ...r, trades_n: trades?.length ?? 0 }));
  fs.writeFileSync(out(lag ? `replay_lag${lag}.json` : 'replay.json'), JSON.stringify({ at: Date.now(), strategy: strategyId, lag, rows: slim, trades: Object.fromEntries(rows.map((r) => [r.id, r.trades || []])) }));
  return rows;
}

function report(rows) {
  const st = readState();
  const fwd = forwardSummary(st);
  const md = [
    render({ title: 'fcgrid 리플레이: 펀딩 극단 역추세 (HL 펀딩 신호)', rows, forward: Object.fromEntries(Object.entries(fwd.bots).map(([k, v]) => [k, { realized_bp: v.realized_bp }])) }),
    fs.existsSync(out('replay_lag1.json')) ? lagNote() : '',
    fwd.markdown,
    readObs(FCGRID_DIR) ? obsMarkdown(obsSummary(readObs(FCGRID_DIR))) : '',
  ].join('\n');
  fs.writeFileSync(out('report.md'), md);
  return md;
}

function lagNote() {
  const r = JSON.parse(fs.readFileSync(out('replay_lag1.json'), 'utf8'));
  const L = ['## 지연 점검 (진입을 1시간 늦춤)', '', '| 봇 | 건수 | 순손익 | 일 t |', '| --- | ---: | ---: | ---: |'];
  for (const x of r.rows.filter((x) => !x.skipped)) L.push(`| ${x.venue} ${x.coin} | ${x.decomposition.trades} | $${x.decomposition.realized_net_usd.toFixed(0)} | ${x.stats.all.t?.toFixed(2) ?? '·'} |`);
  return L.join('\n') + '\n';
}

if (cmd === 'replay') {
  const rows = replay();
  if (Number(opt('lag', '0')) === 0) process.stdout.write(report(rows));
  else console.log('lag replay written');
} else if (cmd === 'forward') {
  const r = await forwardStep();
  console.log(JSON.stringify(r));
  // F observation line (paper, observe only). Its failure never touches the main ledger.
  try {
    const now = Date.now();
    const o = await obsRun({ dir: FCGRID_DIR, now, snap: latestBbo(now) });
    console.log(JSON.stringify({ obs_prem: o.events }));
  } catch (e) { console.error('obs_prem failed:', e.message || e); }
  // keep report.md current: the forward ledger section changes every step
  if (fs.existsSync(out('replay.json'))) {
    const saved = JSON.parse(fs.readFileSync(out('replay.json'), 'utf8'));
    report(saved.rows.map((x) => ({ ...x, trades: saved.trades[x.id] || [] })));
  }
} else if (cmd === 'report') {
  const saved = JSON.parse(fs.readFileSync(out('replay.json'), 'utf8'));
  const rows = saved.rows.map((r) => ({ ...r, trades: saved.trades[r.id] || [] }));
  process.stdout.write(report(rows));
} else {
  console.error('usage: run.mjs replay|forward|report'); process.exit(2);
}
