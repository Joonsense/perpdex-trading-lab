#!/usr/bin/env node
// 내 돈 장부(capital.json)에 HL 입금·출금을 붙인다. 공개 ledger(userNonFundingLedgerUpdates) 한 번 호출, 읽기 전용.
// 주문·서명·이동 없음. 이미 적힌 줄(같은 hash, 또는 같은 금액이 2분 안)은 다시 안 쓴다.
//   node scripts/fcmoney-sync.mjs           실제 반영
//   node scripts/fcmoney-sync.mjs --dry     무엇을 붙일지만 출력
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MONEY_DIR } from '../lib/fcopp/money.mjs';

export const SYNC_SINCE = Date.parse('2026-11-20T00:00:00Z');
const DUP_MS = 120_000;

// HL ledger rows -> capital flows. Only deposit and withdraw move money in or out of the account;
// spot<->perp class transfers stay inside it and are skipped.
export function hlFlows(updates, { since = SYNC_SINCE } = {}) {
  const out = [];
  for (const u of updates || []) {
    const d = u?.delta || {};
    if (!(u?.time >= since)) continue;
    const usd = Number(d.usdc);
    if (!Number.isFinite(usd) || usd <= 0) continue;
    if (d.type === 'deposit') out.push({ venue: 'hyperliquid', dir: 'in', usd, at: new Date(u.time).toISOString(), src: 'hl_ledger', id: `hl:${u.hash}`, estimate: false });
    else if (d.type === 'withdraw') out.push({ venue: 'hyperliquid', dir: 'out', usd: usd + (Number(d.fee) || 0), at: new Date(u.time).toISOString(), src: 'hl_ledger', id: `hl:${u.hash}`, estimate: false });
  }
  return out;
}

export function mergeFlows(cap, add) {
  const flows = [...(cap?.flows || [])];
  const added = [];
  for (const f of add) {
    const dup = flows.some((g) => g.id === f.id || (g.venue === f.venue && g.dir === f.dir && Math.abs(Number(g.usd) - f.usd) < 0.005
      && Math.abs(Date.parse(g.at) - Date.parse(f.at)) <= DUP_MS));
    if (!dup) { flows.push(f); added.push(f); }
  }
  return { cap: { ...(cap || {}), flows }, added };
}

async function main() {
  const dry = process.argv.includes('--dry');
  const file = path.join(MONEY_DIR, 'capital.json');
  const cap = JSON.parse(fs.readFileSync(file, 'utf8'));
  const master = JSON.parse(fs.readFileSync(path.join(MONEY_DIR, 'hl_master.json'), 'utf8')).master;
  if (!/^0x[0-9a-fA-F]{40}$/.test(master || '')) throw new Error('hl_master.json has no master address');
  const { hlInfo } = await import('../lib/hl-info.mjs');
  const updates = await hlInfo({ type: 'userNonFundingLedgerUpdates', user: master, startTime: SYNC_SINCE }, { cls: 'collector' });
  const { cap: next, added } = mergeFlows(cap, hlFlows(updates));
  const at = new Date().toISOString();
  if (added.length && !dry) {
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ...next, synced_at: at }, null, 2));
    fs.renameSync(file + '.tmp', file);
  }
  console.log(`[fcmoney ${at}] hl rows=${updates?.length ?? 0} added=${added.length}${dry ? ' (dry)' : ''}` + added.map((f) => ` ${f.dir}:${f.usd}@${f.at}`).join(''));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => { console.error(`[fcmoney] error ${e.message}`); process.exit(1); });
}
