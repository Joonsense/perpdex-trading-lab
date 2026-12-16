// Telegram Bot API for local jobs: text messages and file groups. IPv4 only (no IPv6 route on
// this Mac; Node's fetch would try it first and hang). Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
// read from ~/.perpdex-lab/telegram.env when not already set.

import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';

// tg-mute (owner 2026-12-06 "실거래 빼고는 모두 다 꺼라"): while ~/.config/tg-real-only exists, only messages sent with
// { real: true } (live trade entry, exit, loss stop, STOP file) reach Telegram; everything else is dropped here with a
// stderr line. Delete the file to send everything again (no restart needed: checked on every send).
export const REAL_ONLY_FILE = path.join(os.homedir(), '.config/tg-real-only');
export const realOnly = (env = process.env) => fs.existsSync(env.TG_REAL_ONLY_FILE || REAL_ONLY_FILE);
function muted(what, text) {
  process.stderr.write(`telegram muted (real-only): ${what} ${String(text || '').split('\n')[0].slice(0, 80)}\n`);
  return Promise.resolve({ muted: true, message_id: null });
}

function env() {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    try { process.loadEnvFile(path.join(os.homedir(), '.perpdex-lab/telegram.env')); } catch { /* reported below */ }
  }
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set');
  return { token, chat };
}

// Transient transport failures are retried (3 tries, 2 s then 6 s apart): 2026-10-05 the weekly perp
// report's sendMediaGroup (two PNGs) ended with "socket hang up" and the job exited 1 with the report
// stored but never delivered (handover #16). A Bot API answer (any status code) is never retried, so a
// message is re-sent only when the first attempt got no answer at all.
const TRANSIENT = /socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|ENETUNREACH| timeout$/;
const RETRY_DELAYS_MS = [2000, 6000];
async function post(method, body, contentType, timeout = 60_000) {
  for (let i = 0; ; i++) {
    try { return await postOnce(method, body, contentType, timeout); } catch (e) {
      if (i >= RETRY_DELAYS_MS.length || !TRANSIENT.test(String(e.message))) throw e;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[i]));
    }
  }
}
function postOnce(method, body, contentType, timeout) {
  const { token } = env();
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: 'api.telegram.org', path: `/bot${token}/${method}`, method: 'POST', family: 4, timeout,
      headers: { 'Content-Type': contentType, 'Content-Length': body.length },
    }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(buf); } catch { /* below */ }
        if (res.statusCode === 200 && j?.ok) resolve(j.result);
        else reject(new Error(`telegram ${method} ${res.statusCode}: ${(j?.description || buf).slice(0, 200)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`telegram ${method} timeout`)));
    req.on('error', reject);
    req.end(body);
  });
}

// text: plain unless parse_mode is given ('HTML'). chat overrides TELEGRAM_CHAT_ID (alerts channel, 2026-10-08);
// thread = message_thread_id of a forum topic; silent = disable_notification.
export function sendMessage(text, { parse_mode, chat, thread, silent, preview = false, real = false } = {}) {
  if (!real && realOnly()) return muted('sendMessage', text);
  const to = chat || env().chat;
  const body = Buffer.from(JSON.stringify({ chat_id: to, text, disable_web_page_preview: !preview, ...(parse_mode ? { parse_mode } : {}),
    ...(thread ? { message_thread_id: Number(thread) } : {}), ...(silent ? { disable_notification: true } : {}) }));
  return post('sendMessage', body, 'application/json');
}

// Read-only Bot API calls used to check a chat before alerts go there (scripts/alerts/check-channel.mjs).
export function getChat(chat) {
  return post('getChat', Buffer.from(JSON.stringify({ chat_id: chat })), 'application/json');
}
export async function getMe() {
  return post('getMe', Buffer.from('{}'), 'application/json');
}
export function getChatMember(chat, user_id) {
  return post('getChatMember', Buffer.from(JSON.stringify({ chat_id: chat, user_id })), 'application/json');
}
export function getChatMemberCount(chat) {
  return post('getChatMemberCount', Buffer.from(JSON.stringify({ chat_id: chat })), 'application/json');
}

// files: [{ name, buffer, caption? }] sent as one album of documents (original PNG, no recompression)
export function sendDocuments(files, { real = false } = {}) {
  if (!real && realOnly()) return muted('sendDocuments', files?.[0]?.caption || files?.[0]?.name);
  const { chat } = env();
  const boundary = `----swan${crypto.randomBytes(12).toString('hex')}`;
  const parts = [];
  const field = (name, value) => parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  field('chat_id', chat);
  field('media', JSON.stringify(files.map((f, i) => ({ type: 'document', media: `attach://f${i}`, ...(f.caption ? { caption: f.caption } : {}) }))));
  files.forEach((f, i) => {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="f${i}"; filename="${f.name}"\r\nContent-Type: image/png\r\n\r\n`));
    parts.push(f.buffer, Buffer.from('\r\n'));
  });
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return post('sendMediaGroup', Buffer.concat(parts), `multipart/form-data; boundary=${boundary}`, 120_000);
}

export const escHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
