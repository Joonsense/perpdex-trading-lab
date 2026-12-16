#!/usr/bin/env node
// 자동 주문 쌍 가격차 페이퍼를 live_bbo 기록으로 이어 걷는다 (lib/fcopp/autobook.mjs). 네트워크 없음.
//   node scripts/fcopp-autobook.mjs          paper_auto.json 갱신
//   node scripts/fcopp-autobook.mjs --dry    결과만 출력
import fs from 'node:fs';
import path from 'node:path';
import { MONEY_DIR } from '../lib/fcopp/money.mjs';
import { stepAuto, newAutoBook, AUTO } from '../lib/fcopp/autobook.mjs';
import { appendChance } from '../lib/fcopp/chance.mjs';
import { runQuick } from '../lib/fcopp/quickbook.mjs';

const dry = process.argv.includes('--dry');
const file = path.join(MONEY_DIR, 'paper_auto.json');
const dir = path.join(MONEY_DIR, 'live_bbo');
let book = newAutoBook();
try { book = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
if (book.version !== AUTO.version) book = newAutoBook();
const recs = [];
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
  for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { recs.push(JSON.parse(line)); } catch {}
  }
}
const ev = stepAuto(book, recs);
const quick = runQuick(recs);
const qm = quick.variants.find((v) => v.id === quick.main);
let ch = { hours: 0, follows: 0 }, chm = { hours: 0, follows: 0 };
if (!dry) { fs.writeFileSync(file + '.tmp', JSON.stringify(book)); fs.renameSync(file + '.tmp', file); ch = appendChance(MONEY_DIR, recs); chm = appendChance(MONEY_DIR, recs, 'manual');
  const qf = path.join(MONEY_DIR, 'paper_quick.json'); fs.writeFileSync(qf + '.tmp', JSON.stringify(quick)); fs.renameSync(qf + '.tmp', qf); }
console.log(`[fcopp-autobook ${book.at}] ${AUTO.version} hours=${ev.hours} signals=${ev.signals} queued=${ev.queued} opened=${ev.opened} closed=${ev.closed} open=${book.open.length} trades=${book.trades.length} chance_hours+${ch.hours} follows+${ch.follows} manual_hours+${chm.hours} manual_follows+${chm.follows} quick ${quick.main} n=${qm?.n} mean=${qm?.mean_bps} open=${qm?.open} with_open=${qm?.with_open_mean_bps}${dry ? ' (dry)' : ''}`);
