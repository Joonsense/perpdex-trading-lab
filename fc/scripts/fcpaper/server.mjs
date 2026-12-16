#!/usr/bin/env node
// Standalone funding carry paper dashboard. The same handler is mounted at /carry on the one port hub (8749).
//   node scripts/fcpaper/server.mjs [--port 8747]      binds 127.0.0.1 only
import http from 'node:http';
import { FCPAPER_DIR } from '../../lib/fcpaper/config.mjs';
import { carryHandle } from './handler.mjs';

const args = process.argv.slice(2);
const PORT = Number(args[args.indexOf('--port') + 1] || process.env.FCPAPER_PORT || 8747) || 8747;
const HOST = '127.0.0.1';
const origins = [`http://${HOST}:${PORT}`, `http://localhost:${PORT}`];

const server = http.createServer((req, res) => carryHandle(req, res, new URL(req.url, `http://${HOST}:${PORT}`), { origins }));
server.listen(PORT, HOST, () => console.log(`[fcpaper-ui] http://${HOST}:${PORT}  store ${FCPAPER_DIR}  pid ${process.pid}`));
