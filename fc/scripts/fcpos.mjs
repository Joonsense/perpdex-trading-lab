#!/usr/bin/env node
// Every open paper position in one table (lib/fcpos/positions.mjs). Read only; writes positions.json and positions.md
// next to the fcopp ledgers. No orders, no keys, no network.
//   node scripts/fcpos.mjs [--all]     (--all lists every row in the md, default the 60 closing first plus flagged)
import fs from 'node:fs';
import path from 'node:path';
import { load, dirs, LEDGER_KO, fmtH } from '../lib/fcpos/positions.mjs';

const d = dirs();
const v = load();
const all = process.argv.includes('--all');
const pct = (bp) => (bp == null ? '' : `${(bp / 100).toFixed(2)}%`);
const bp = (x) => (x == null ? '' : `${x.toFixed(1)}`);
const iso = (ms) => (ms ? new Date(ms).toISOString().slice(5, 16).replace('T', ' ') : '');

const L = [`# 보유 포지션 (페이퍼) ${new Date(v.at).toISOString().slice(0, 16).replace('T', ' ')}Z`, '',
  '전부 페이퍼다. 실주문 없음. 가격 % = 진입가 대비 (롱·숏 방향 반영), 순손익 = 가격 + 펀딩 − 비용. 시각은 UTC.', '',
  '## 장부별', '', '| 장부 | 종류 | 보유 | 평균 보유 | 평균 순bp | 최악 | 최고 | 1시간 안 청산 | 경고 |', '|---|---|---|---|---|---|---|---|---|',
  ...v.groups.map((g) => `| ${LEDGER_KO[g.ledger] || g.ledger} | ${g.type} | ${g.n} | ${fmtH(g.mean_held_h)} | ${bp(g.mean_net_bp)} | ${bp(g.worst_bp)} | ${bp(g.best_bp)} | ${g.closing_1h} | ${g.flagged} |`), ''];
const flagged = v.rows.filter((r) => r.state !== '보유');
const list = all ? v.rows : [...new Set([...flagged, ...v.rows.slice(0, 60)])];
L.push('## 포지션 (청산 빠른 순)', '', '| 장부 | 종류 | 이름 | 진입 | 보유 | 가격 % | 펀딩bp | 순bp | 청산까지 | 청산 조건 | 조건까지 bp | 상태 | 마크 나이 |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of list) L.push(`| ${LEDGER_KO[r.ledger] || r.ledger} | ${r.type} | ${r.name} | ${iso(r.entry_at)} | ${fmtH(r.held_h)} | ${pct(r.price_bp)} | ${bp(r.funding_bp)} | ${bp(r.net_bp)} | ${r.left_h == null ? '기한 없음' : r.left_h <= 0 ? `지남 ${fmtH(-r.left_h)}` : fmtH(r.left_h)} | ${r.rule}${r.trigger ? ' · ' + r.trigger : ''} | ${bp(r.trigger_dist_bp)} | ${r.state} | ${fmtH(r.stale_h)} |`);
if (!all && v.rows.length > list.length) L.push('', `나머지 ${v.rows.length - list.length}건은 \`node scripts/fcpos.mjs --all\`.`);
fs.writeFileSync(path.join(d.fcopp, 'positions.json'), JSON.stringify(v));
fs.writeFileSync(path.join(d.fcopp, 'positions.md'), L.join('\n') + '\n');
console.log(L.slice(0, 6 + v.groups.length + 2).join('\n'));
console.log(`rows ${v.rows.length}, flagged ${flagged.length} -> ${path.join(d.fcopp, 'positions.md')}`);
