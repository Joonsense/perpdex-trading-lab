// Venue issues journal (lib/fcjournal/issues.mjs + db issues table): rejects in any mode, slippage, partial and latency only
// on live legs, dedup on re-sync, append-only, weekly grouping per venue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { issuesFromExec, topIssues, issuesText } from '../lib/fcjournal/issues.mjs';
import { openDb, appendIssues, issueRows } from '../lib/fcjournal/db.mjs';
import { weeklyText } from '../lib/fcjournal/weekly.mjs';

const leg = (o) => ({ venue: 'lighter', sym: 'ZRO', side: 'buy', asked: 10, filled: 10, px: 2.0, touch: 2.0, src: 'venue', status: 'sent', error: null, ms: 400, client_id: 'c1', ...o });
const step = (mode, ev, at = '2026-11-20T01:00:00Z') => ({ kind: 'step', mode, at, entered: [], closed: [], unwound: [], skipped: [], errors: [], ...ev });

test('live: reject code, slippage past 2bp, partial fill, slow reply each become one row', () => {
  const lines = [step('live', {
    entered: [{ key: 'ZRO:a>b', legs: [leg({ px: 2.001, client_id: 'a' }), leg({ venue: 'extended', side: 'sell', filled: 6, px: 2.0, client_id: 'b', ms: 4200 })] }],
    skipped: [{ key: 'ZRO:c>d', legs: [leg({ status: 'rejected', filled: 0, error: 'order failed code=21733 price out of band', client_id: 'c' }), leg({ venue: 'extended', filled: 0, status: 'sent', client_id: 'd' })] }],
  })];
  const rows = issuesFromExec(lines);
  const k = rows.map((r) => `${r.venue}:${r.kind}:${r.code}`).sort();
  assert.deepEqual(k, ['extended:latency:slow', 'extended:partial:partial', 'extended:reject:no_fill', 'lighter:reject:code=21733', 'lighter:slippage:slippage']);
  const s = rows.find((r) => r.kind === 'slippage');
  assert.equal(s.bp, 5);
  assert.equal(rows.find((r) => r.kind === 'partial').bp, 60);
});

test('dry: only rejections count (fills are simulated at the touch)', () => {
  const rows = issuesFromExec([step('dry', {
    entered: [{ key: 'k', legs: [leg({ src: 'dry_touch', ms: 9000, filled: 1 })] }],
    errors: [{ key: 'k2', legs: [leg({ status: 'rejected', error: 'rfq market: IOC accepted but never fills' })] }],
  })]);
  assert.deepEqual(rows.map((r) => [r.kind, r.code]), [['reject', 'rfq_market']]);
});

test('db: re-sync adds nothing, rows cannot be changed, weekly groups per venue', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jissues-')), 'j.db');
  const db = await openDb(file);
  const lines = [step('live', { skipped: [{ key: 'k', legs: [leg({ status: 'error', error: 'timeout after 30s', filled: 0 }), leg({ venue: 'extended', status: 'rejected', error: 'code=1140', filled: 0, client_id: 'x' })] }] }),
    step('live', { skipped: [{ key: 'k', legs: [leg({ status: 'error', error: 'timeout after 30s', filled: 0 })] }] }, '2026-11-20T02:00:00Z')];
  const rows = issuesFromExec(lines);
  assert.equal(appendIssues(db, rows), 3);
  assert.equal(appendIssues(db, rows), 0);
  assert.throws(() => db.exec("UPDATE issues SET code='x'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM issues'), /append-only/);
  const top = topIssues(issueRows(db, '2026-11-19T00:00:00Z'));
  assert.deepEqual(top.map((v) => [v.venue, v.n]), [['lighter', 2], ['extended', 1]]);
  assert.equal(top[0].top[0].code, 'timeout');
  assert.equal(issueRows(db, '2026-11-21T00:00:00Z').length, 0);
  db.close();
  const text = weeklyText({ version: 'w', rules: 'r', at: 'now', n: 0, breakdown: { strategies: [], tags: [], loss_top3: [] }, proposals: [], rejects: [], issues: top });
  assert.match(text, /거래소별 이슈 상위/);
  assert.match(text, /lighter 2건/);
  assert.match(issuesText([]).join('\n'), /기록 없음/);
});
