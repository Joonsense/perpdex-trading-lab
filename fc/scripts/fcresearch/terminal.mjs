#!/usr/bin/env node
// Quant Intelligence Terminal: local read only dashboard over the research store.
// GET only. No DB, no exchange, no keys, no network, no writes. /opps is the Opportunity Command Center (FCOPP_DIR files).
//   node scripts/fcresearch/terminal.mjs [--port 8749]      binds 127.0.0.1 only
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { researchApi } from '../../lib/fcresearch/api.mjs';
import { terminalApi } from '../../lib/fcresearch/terminal_api.mjs';
import { RESEARCH_DIR } from '../../lib/fcresearch/store.mjs';
import { oppsApi, healthView, boardApi } from '../../lib/fcopp/api.mjs';
import { realLedger, REAL_DIRS } from '../../lib/fcreal/real.mjs';
import { realTradesView, loadContext } from '../../lib/fcreal/fills.mjs';
import { JOURNAL_DB } from '../../lib/fcjournal/db.mjs';
import { loadMoney, MONEY_DIR } from '../../lib/fcopp/money.mjs';
import { loadChance } from '../../lib/fcopp/chance.mjs';
import { loadTodo } from '../../lib/fcopp/todo.mjs';
import { FARM_OK, farmHtml } from '../../lib/fcopp/hub.mjs';
import { carryHandle } from '../fcpaper/handler.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const args = process.argv.slice(2);
const i = args.indexOf('--port');
const PORT = Number((i >= 0 && args[i + 1]) || process.env.FCTERMINAL_PORT || 8749) || 8749;
const HOST = '127.0.0.1';
// One port (owner 2026-11-19 "1개의 포트에 다양하게 넣고 선택"): / is a hub that picks a screen; 8077 swan-farm (separate
// Python engine) is shown read only under /farm by proxying its GET routes. The engines stay separate processes.
const FARM_BASE = process.env.FARM_BASE || 'http://127.0.0.1:8077';
async function farmProxy(u, res) {
  const sub = u.pathname.slice('/farm'.length) || '/';
  if (!FARM_OK.test(sub)) return send(res, 404, { error: 'not a farm route' });
  try {
    const r = await fetch(FARM_BASE + sub + u.search, { signal: AbortSignal.timeout(20000) });
    const type = r.headers.get('content-type') || 'application/octet-stream';
    if (sub === '/') return send(res, r.status, farmHtml(await r.text()), 'text/html; charset=utf-8');
    return send(res, r.status, Buffer.from(await r.arrayBuffer()), type);
  } catch (e) {
    return send(res, 502, `<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;padding:24px;background:#111;color:#ddd">8077 (swan-farm) 응답 없음: ${String(e.message).replace(/[<>&]/g, '')}<br>엔진은 따로 돌고 있으니 잠시 뒤 다시 열어 보세요.</body>`, 'text/html; charset=utf-8');
  }
}

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, `http://${HOST}:${PORT}`);
    // funding carry paper (was its own port 8747): same handler, mounted here. Its one write, a paper close request for a
    // forward trade, stays same-origin only.
    if (u.pathname === '/carry' || u.pathname.startsWith('/carry/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && u.pathname === '/carry/api/close')) return send(res, 405, { error: 'read only' });
      const sub = new URL((u.pathname.slice('/carry'.length) || '/') + u.search, u.origin);
      carryHandle(req, res, sub, { prefix: '/carry', origins: [`http://${HOST}:${PORT}`, `http://localhost:${PORT}`] });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'read only' });
    if (u.pathname === '/' || u.pathname === '/hub') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'hub.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/terminal' || u.pathname === '/index.html') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'terminal.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/hub.mjs') return send(res, 200, fs.readFileSync(path.join(ROOT, 'lib', 'fcopp', 'hub.mjs')), 'text/javascript; charset=utf-8');
    if (u.pathname === '/farm' || u.pathname.startsWith('/farm/')) { farmProxy(u, res); return; }
    if (u.pathname === '/board') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'board.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/live') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'live.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/chance' || u.pathname === '/check') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', u.pathname.slice(1) + '.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/money') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'money.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/opps' || u.pathname === '/opps.html') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'opps.html')), 'text/html; charset=utf-8');
    if (u.pathname === '/ui.css') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui', 'ui.css')), 'text/css; charset=utf-8');
    if (u.pathname === '/swan.css') return send(res, 200, fs.readFileSync(path.join(ROOT, 'assets', 'swan.css')), 'text/css; charset=utf-8');
    const font = u.pathname.match(/^\/assets\/fonts\/([\w.-]+\.woff2)$/);
    if (font) {
      const f = path.join(ROOT, 'assets', 'fonts', font[1]);
      return fs.existsSync(f) ? send(res, 200, fs.readFileSync(f), 'font/woff2', { 'cache-control': 'max-age=86400' }) : send(res, 404, { error: 'no font' });
    }
    if (u.pathname === '/favicon.ico') return send(res, 204, '');
    // process alive is not pipeline healthy: report the opportunity scan and its data freshness too
    if (u.pathname === '/api/health') { const o = healthView(); return send(res, 200, { ok: true, read_only: true, store: RESEARCH_DIR, opps: { state: o.state, scan_age_h: o.scan_age_h ?? null, data_lag_h: o.data_lag_h ?? null, bad_sources: (o.bad_sources || []).map((b) => b.source) } }); }
    if (u.pathname === '/api/opps/board') { boardApi().then((b) => send(res, 200, b), (e) => send(res, 500, { error: e.message })); return; }
    // real trading ledger (owner 2026-11-20): read only, also fetched by the 8077 farm page, so that origin may read it
    // 손익은 거래 기록(체결, account 범위)에서만 (owner 2026-11-30): 입금·이체는 손익에 넣지 않는다
    if (u.pathname === '/api/opps/money') {
      realTradesView(JOURNAL_DB, loadContext(REAL_DIRS.fcopp, REAL_DIRS.venuecheck), { page: 1, per: 1 }, { fcoppDir: REAL_DIRS.fcopp })
        .then((v) => v?.cum?.account ?? null, () => null)
        .then((trades) => send(res, 200, loadMoney({ real: realLedger(), trades })), (e) => send(res, 500, { error: String(e?.message || e).slice(0, 200) }));
      return;
    }
    if (u.pathname === '/api/opps/chance') return send(res, 200, loadChance(MONEY_DIR, Date.now(), u.searchParams.get('g') === 'manual' ? 'manual' : 'auto'));
    if (u.pathname === '/api/opps/trades') {
      const g = (k) => u.searchParams.get(k) || null;
      realTradesView(JOURNAL_DB, loadContext(REAL_DIRS.fcopp, REAL_DIRS.venuecheck),
        { page: g('page'), per: g('per'), venue: g('venue'), source: g('source'), status: g('status'), sym: g('sym'), all: g('all') }, { fcoppDir: REAL_DIRS.fcopp })
        .then((v) => send(res, 200, v), (e) => send(res, 500, { error: String(e?.message || e).slice(0, 200) }));
      return;
    }
    if (u.pathname === '/api/opps/todo') return send(res, 200, loadTodo());
    if (u.pathname === '/api/opps/live') return send(res, 200, realLedger(), undefined, { 'access-control-allow-origin': 'http://127.0.0.1:8077' });
    if (u.pathname.startsWith('/api/opps/')) { const r = oppsApi(u); if (r) return send(res, r.code, r.body); }
    if (u.pathname.startsWith('/api/terminal/')) { const r = terminalApi(u); if (r) return send(res, r.code, r.body); }
    if (u.pathname.startsWith('/api/research/')) { const r = researchApi(u); if (r) return send(res, r.code, r.body); }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e.code === 400 ? 400 : 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => console.log(`[fc-terminal] http://${HOST}:${PORT}  store ${RESEARCH_DIR}  pid ${process.pid}`));
