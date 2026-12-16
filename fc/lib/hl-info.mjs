// Every api.hyperliquid.xyz/info call from this site goes through here, so it is
// charged to the shared same-IP weight ledger (lib/hl-ledger.mjs).
//   cls 'web'       page handlers (priority over the collector)
//   cls 'collector' scheduled collection (waits longer, yields to web)
// Throws LedgerBusyError when the budget does not free up within maxWaitMs, so
// withCache() keeps serving the previous value instead of hammering HL.

import { reserve, charge, report429, weight, extraWeight } from './hl-ledger.mjs';

export { LedgerBusyError } from './hl-ledger.mjs';

const INFO_URL = 'https://api.hyperliquid.xyz/info';

export async function hlInfo(body, { cls = 'web', maxWaitMs } = {}) {
  const w = weight(body.type);
  await reserve(cls, w, maxWaitMs ?? (cls === 'web' ? 4000 : 120_000));
  const res = await fetch(INFO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    if (res.status === 429) report429(`swan-${cls}`);
    const text = await res.text().catch(() => '');
    const detail = text.trim();
    // an empty or "null" body says nothing; without it the message was "429: null" and read as a template hole on /venues/gaps/ (2026-10-19)
    throw new Error(`HL info ${body.type} ${res.status}` + (detail && detail !== "null" ? `: ${detail.slice(0, 200)}` : ""));
  }
  const data = await res.json();
  charge(cls, extraWeight(body.type, data));
  return data;
}
