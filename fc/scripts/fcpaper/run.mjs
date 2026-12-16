#!/usr/bin/env node
// Funding carry paper engine CLI (local only). owner 2026-11-18: forward --loop runs under launchd
// com.perpdexlab.fcpaper-forward (KeepAlive, plist in ~/Library/LaunchAgents, not in this repo).
//   node --env-file=.env scripts/fcpaper/run.mjs replay [--from ISO] [--to ISO] [--hold auto|1|2|4|8] [--id NAME] [--force]
//   node --env-file=.env scripts/fcpaper/run.mjs lab [--from ISO] [--to ISO]     replays hold 1/2/4/8/auto + experiment 12/24
//   node --env-file=.env scripts/fcpaper/run.mjs forward [--loop]               forward paper, one pass or every hour at :12
//   node scripts/fcpaper/run.mjs close <trade_id>                                manual paper close (forward)
//   node --env-file=.env scripts/fcpaper/run.mjs dq                              data quality snapshot
// Reads Postgres read-only. Writes only under FCPAPER_DIR (default ~/.perpdex-lab/fcpaper).

import postgres from 'postgres';
import fs from 'node:fs';
import path from 'node:path';
import { FCPAPER_DIR, EXPERIMENT_LONG_HOLDS, HOUR } from '../../lib/fcpaper/config.mjs';
import { runReplay, runForwardOnce, requestManualClose } from '../../lib/fcpaper/runner.mjs';
import { dataQuality } from '../../lib/fcpaper/dq.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (k, d = null) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const flag = (k) => args.includes(`--${k}`);
const log = (s) => console.log(`[fcpaper ${new Date().toISOString()}] ${s}`);
const REPLAY_FROM = '2026-10-25T00:00:00Z'; // every site venue has live (not backfilled) hourly readings from 10-24 19:00

function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL missing (run with --env-file=.env)');
  return postgres(url, { max: 2, idle_timeout: 20, connection: { default_transaction_read_only: 'on', application_name: 'fcpaper-readonly' } });
}

async function main() {
  if (cmd === 'close') { console.log(JSON.stringify(requestManualClose(args[1]), null, 1)); return; }
  const sql = db();
  try {
    if (cmd === 'replay' || cmd === 'lab') {
      const from = new Date(opt('from', REPLAY_FROM)).getTime();
      const to = opt('to') ? new Date(opt('to')).getTime() : Math.floor((Date.now() - HOUR) / HOUR) * HOUR;
      const variants = cmd === 'lab'
        ? [['hold-1', { fixed_hold_h: 1 }], ['hold-2', { fixed_hold_h: 2 }], ['hold-4', { fixed_hold_h: 4 }], ['hold-8', { fixed_hold_h: 8 }], ['auto', {}],
           ['exp-hold-12', { ...EXPERIMENT_LONG_HOLDS, fixed_hold_h: 12, experiment: true }], ['exp-hold-24', { ...EXPERIMENT_LONG_HOLDS, fixed_hold_h: 24, experiment: true }]]
        : [[opt('id', `replay-${opt('hold', 'auto')}`), opt('hold', 'auto') === 'auto' ? {} : { fixed_hold_h: Number(opt('hold')) }]];
      const lab = [];
      for (const [id, over] of variants) {
        const r = await runReplay(sql, { from, to, runId: id, cfgOver: over, force: flag('force') || cmd === 'lab', log });
        const m = r.metrics;
        log(`${id}: trades ${m.realized.n} net $${m.realized.net_usd} rejected ${m.signals.rejected} accepted ${m.signals.accepted} events ${r.events}`);
        lab.push({ id, over, experiment: !!over.experiment, metrics: m });
      }
      if (cmd === 'lab') fs.writeFileSync(path.join(FCPAPER_DIR, 'lab.json'), JSON.stringify({ built_at: new Date().toISOString(), from, to, runs: lab.map((x) => ({ id: x.id, over: x.over, experiment: x.experiment })) }, null, 1));
    } else if (cmd === 'forward') {
      // fail streak goes to forward/loop.json (the fcopp watch alerts at 2 in a row); a run that never returns
      // (stuck socket or query) exits so launchd KeepAlive starts a fresh process instead of a silent stall
      const loopState = { fail_streak: 0, last_error: null };
      const once = async () => {
        const guard = flag('loop') ? setTimeout(() => { log('forward run over 40 min, exiting for launchd restart'); process.exit(3); }, 40 * 60_000) : null;
        try { await runForwardOnce(sql, { log }); loopState.fail_streak = 0; loopState.last_error = null; } catch (e) {
          loopState.fail_streak++; loopState.last_error = String(e?.message || e).slice(0, 300);
          log(`forward error (${loopState.fail_streak} in a row): ${e.message}`);
        } finally { if (guard) clearTimeout(guard); }
      };
      await once();
      if (flag('loop')) {
        let stop = false;
        for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stop = true; log(`${s}: stopping after this wait`); process.exit(0); });
        while (!stop) {
          const now = Date.now();
          const next = Math.floor(now / HOUR) * HOUR + 12 * 60_000; // :12, after collect-venues (:05) has written the hour
          const wait = (next > now ? next : next + HOUR) - now;
          fs.writeFileSync(path.join(FCPAPER_DIR, 'forward', 'loop.json'), JSON.stringify({ pid: process.pid, next_run_at: new Date(now + wait).toISOString(), ...loopState, at: new Date(now).toISOString() }));
          await new Promise((r) => setTimeout(r, wait));
          await once();
        }
      }
    } else if (cmd === 'dq') {
      const dq = await dataQuality(sql);
      fs.mkdirSync(FCPAPER_DIR, { recursive: true });
      fs.writeFileSync(path.join(FCPAPER_DIR, 'dq.json'), JSON.stringify(dq, null, 1));
      log(`dq written: ${dq.venues.length} venues`);
    } else {
      console.log('usage: run.mjs replay|lab|forward [--loop]|close <trade_id>|dq');
      process.exitCode = 2;
    }
  } finally { if (!flag('loop')) await sql.end({ timeout: 5 }); }
}

main().catch((e) => { console.error(e); process.exit(1); });
