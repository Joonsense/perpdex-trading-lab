#!/usr/bin/env node
// News tag collector (lib/fcnews/tags.mjs, a feature only, never decides a trade). launchd com.perpdexlab.fcnews every 15 min.
//   node scripts/fcnews/run.mjs        fetch the queries, append new tagged items to FCOPP_DIR/news/news.jsonl
// Google News RSS only (free, no key, no HL call). The first run marks its backlog backfill: true (reference only).
import fs from 'node:fs';
import path from 'node:path';
import { FCOPP_DIR } from '../../lib/fcopp/config.mjs';
import { QUERIES, parseRss, newRows, normTitle } from '../../lib/fcnews/tags.mjs';

const DIR = path.join(FCOPP_DIR, 'news');
const FILE = path.join(DIR, 'news.jsonl');
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

async function feed(q) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:1d`)}&hl=en-US&gl=US&ceid=US:en`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; fcnews/1.0)' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

export function readRows(file = FILE) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const old = readRows();
  const known = new Set(old.map((r) => normTitle(r.title)));
  const backfill = old.length === 0;
  const now = Date.now();
  const rows = [];
  let fails = 0;
  for (const q of QUERIES) {
    try { rows.push(...newRows(parseRss(await feed(q)), known, { now, backfill })); } catch (e) { fails++; log(`${q}: ${e.message}`); }
    await new Promise((r) => setTimeout(r, 1500));
  }
  rows.sort((a, b) => a.pub - b.pub);
  if (rows.length) fs.appendFileSync(FILE, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const tagged = rows.filter((r) => r.tags.length);
  log(`news: ${rows.length} new (${tagged.length} tagged)${backfill ? ' backfill' : ''}, ${fails}/${QUERIES.length} queries failed, total ${old.length + rows.length}`);
  if (fails === QUERIES.length) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
