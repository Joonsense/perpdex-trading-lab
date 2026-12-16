// Hyperliquid in fcopp (2026-11-20): live_bbo quotes from one metaAndAssetCtxs, the node side of the exec sidecar
// (markets, state, order routing), the mainnet venuecheck gate, reconcile on an empty venue, adapt-1 sizing.
// No network: every HL info call is a fake that records its body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_KEYCHAIN = '0';
process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-hl-test-'));
const { hyperliquidQuotes, fetchHyperliquidQuotes } = await import('../lib/fcopp/hlbook.mjs');
const H = await import('../lib/fcopp/hlexec.mjs');
const X = await import('../lib/fcopp/exec.mjs');

const META = { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'kPEPE', szDecimals: 0, maxLeverage: 10 }, { name: 'OLD', szDecimals: 1, isDelisted: true }] };
const CTXS = [
  { midPx: '97000.5', impactPxs: ['96990', '97010'], markPx: '97001', oraclePx: '96995', funding: '0.0000125', openInterest: '100', dayNtlVlm: '1e9' },
  { midPx: '0.0105', impactPxs: null, markPx: '0.0105', oraclePx: '0.0104', funding: '0.00002', openInterest: '1000000', dayNtlVlm: '5e6' },
  { midPx: '1', impactPxs: ['0.9', '1.1'], markPx: '1' },
];
const fakeInfo = (answers) => {
  const calls = [];
  const fn = async (body) => { calls.push(body); const a = answers[body.type]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(body) : a; };
  fn.calls = calls;
  return fn;
};

test('hyperliquidQuotes: impact prices as bid/ask, kPEPE per PEPE, delisted dropped, mid fallback marked', () => {
  const q = hyperliquidQuotes([META, CTXS], 1000);
  assert.deepEqual(q.map((x) => x.c), ['BTC', 'PEPE']);
  const [b, p] = q;
  assert.equal(b.bid, 96990); assert.equal(b.ask, 97010); assert.equal(b.spread_src, 'impact');
  assert.equal(b.venue, 'hyperliquid'); assert.equal(b.src, 'live_bbo'); assert.equal(b.ts, 1000);
  assert.equal(b.oi, 100 * 97001); assert.equal(b.f1h, 0.0000125);
  assert.ok(Math.abs(p.bid - 0.0105 / 1000) < 1e-15); assert.equal(p.spread_src, 'mid');
  assert.deepEqual(hyperliquidQuotes(null, 1), []);
});

test('fetchHyperliquidQuotes: exactly one metaAndAssetCtxs call, meta handed back for the exec cache', async () => {
  const info = fakeInfo({ metaAndAssetCtxs: [META, CTXS] });
  const r = await fetchHyperliquidQuotes(info);
  assert.deepEqual(info.calls, [{ type: 'metaAndAssetCtxs' }]);
  assert.equal(r.quotes.length, 2);
  assert.equal(r.meta, META);
});

test('hlMarketRow and hlStateOf: HL steps, $10 minimum, signed positions', () => {
  assert.deepEqual(H.hlMarketRow(META.universe[0]), { size_step: 1e-5, px_step: 0.1, min_size: 1e-5, min_notional: 10, sz_decimals: 5, max_leverage: 40, is_rfq: false });
  assert.equal(H.hlMarketRow(META.universe[2]), null);
  const st = H.hlStateOf({ marginSummary: { accountValue: '123.4' }, withdrawable: '100', assetPositions: [{ position: { coin: 'BTC', szi: '-0.001', entryPx: '97000', leverage: { value: 1 } } }, { position: { coin: 'ETH', szi: '0' } }] });
  assert.deepEqual(st, { equity: 123.4, available: 100, positions: { BTC: { size: -0.001, entry_px: 97000, lev: 1 } } });
});

test('hlSidecar: markets from the scan meta (no call), state without keys says keys_missing (no call), orders unsigned', async () => {
  H.setHlMeta(META);
  const info = fakeInfo({});
  const m = await H.hlSidecar({ cmd: 'markets', venue: 'hyperliquid', syms: ['BTC', 'NOPE'] }, { info });
  assert.equal(m.ok, true); assert.equal(m.result.BTC.size_step, 1e-5); assert.equal(m.result.NOPE, null);
  const s = await H.hlSidecar({ cmd: 'state', venue: 'hyperliquid' }, { info });
  assert.deepEqual(s.result.keys_missing, ['HYPERLIQUID_AGENT_ADDRESS']);
  const o = await H.hlSidecar({ cmd: 'order', venue: 'hyperliquid', orders: [{ client_id: 'c1' }] }, { info, env: { HYPERLIQUID_AGENT_ADDRESS: '0x' + '1'.repeat(40) } });
  assert.equal(o.result[0].status, 'unsigned');
  assert.equal(info.calls.length, 0);
});

test('hlSidecar: master from userRole once (cached in a file), state from clearinghouseState, order goes to python with meta and master', async () => {
  H.setHlMeta(META);
  const agent = '0x' + 'a'.repeat(40), master = '0x' + 'b'.repeat(40);
  const info = fakeInfo({ userRole: { role: 'agent', data: { user: master } }, userAbstraction: 'default', clearinghouseState: { marginSummary: { accountValue: '50' }, withdrawable: '50', assetPositions: [] } });
  const env = { HYPERLIQUID_AGENT_ADDRESS: agent, HYPERLIQUID_AGENT_PRIVATE: 'x' };
  const s = await H.hlSidecar({ cmd: 'state', venue: 'hyperliquid' }, { info, env });
  assert.deepEqual(s.result, { equity: 50, available: 50, positions: {}, mode: 'default' });
  let seen = null;
  const py = async (req, o) => { seen = { req, o }; return { ok: true, venue: 'hyperliquid', cmd: 'order', result: [] }; };
  await H.hlSidecar({ cmd: 'order', venue: 'hyperliquid', orders: [{ client_id: 'c1', sym: 'BTC' }], send: true }, { info, env, live: true, py });
  assert.equal(seen.req.master, master); assert.equal(seen.req.meta.universe.length, 3); assert.equal(seen.o.live, true);
  assert.deepEqual(info.calls.map((c) => c.type), ['userRole', 'clearinghouseState', 'userAbstraction']); // second master read came from the file
  const bad = await H.hlSidecar({ cmd: 'state', venue: 'hyperliquid' }, { info: fakeInfo({ userRole: { role: 'user' } }), env: { HYPERLIQUID_AGENT_ADDRESS: '0x' + 'c'.repeat(40) } });
  assert.equal(bad.ok, false); assert.match(bad.error, /not an agent wallet/);
});

test('live gate: hyperliquid is a signing venue but needs venuecheck on mainnet, lighter and extended pass', () => {
  assert.ok(X.EXEC.venues.includes('hyperliquid'));
  const fn = { venues: { hyperliquid: { functional_ok: true, nets: ['testnet'] }, lighter: { functional_ok: true, nets: ['testnet', 'mainnet'] }, extended: { functional_ok: true, nets: ['mainnet'] } } };
  assert.equal(X.liveFunctionalOk(fn, 'hyperliquid'), false);
  assert.equal(X.liveFunctionalOk(fn, 'lighter'), true);
  assert.equal(X.liveFunctionalOk(fn, 'extended'), true);
  assert.equal(X.liveFunctionalOk({ venues: { lighter: { functional_ok: true } } }, 'lighter'), false);
});

test('reconcile: a venue the book holds nothing on and cannot be read is skipped, a held venue still stops trading', async () => {
  const call = async ({ venue }) => (venue === 'hyperliquid' ? { ok: false, error: '429' } : { ok: true, result: { equity: 100, positions: {} } });
  assert.deepEqual(await X.reconcile(X.newExecBook(), call), []);
  const book = X.newExecBook();
  book.open.push({ key: 'BTC:hyperliquid>lighter', c: 'BTC', long: { venue: 'hyperliquid', sym: 'BTC', size: 0.001, px: 97000 }, short: { venue: 'lighter', sym: 'BTC', size: 0.001, px: 97010 } });
  const diff = await X.reconcile(book, call);
  assert.ok(diff.some((d) => /^hyperliquid state 429/.test(d)), diff.join('; '));
});

test('adapt-1: entry ratio follows the edge and the pair live record, clamped, off when not configured', () => {
  const o = (net) => ({ net_bps: net, instruments: [{ venue: 'lighter' }, { venue: 'extended' }] });
  assert.equal(X.adaptOf(o(20)).mult, 1);
  assert.equal(X.adaptOf(o(10)).mult, 0.5);
  assert.equal(X.adaptOf(o(60)).mult, 1.5);
  // closed live trades on the pair: $100 legs, realized_usd = bps / 100
  const live = (bps) => ({ ...X.newExecBook(), closed: bps.map((b) => ({ mode: 'live', long: { venue: 'lighter', size0: 50, px: 2 }, short: { venue: 'extended' }, realized_usd: b / 100 })) });
  assert.equal(X.adaptOf(o(20), live([5, 6, 7])).mult, 1.25);
  assert.equal(X.adaptOf(o(20), live([-5, -6, -7])).mult, 0.5);
  assert.equal(X.adaptOf(o(20), live([5, 6])).mult, 1);            // fewer than rec_n: no record effect
  assert.equal(X.adaptOf(o(10), live([-5, -6, -7])).mult, 0.25);   // 0.5 x 0.5 at the floor
  assert.equal(X.adaptOf(o(60), live([5, 6, 7])).mult, 1.5);       // 1.5 x 1.25 clamped
  assert.deepEqual(X.adaptOf(o(10), null, { ...X.EXEC, adapt: null }), { mult: 1 });
});

test('trade env: HYPERLIQUID_ names join the sidecar env', () => {
  const f = path.join(process.env.FCOPP_DIR, 'trade.env');
  fs.writeFileSync(f, 'HYPERLIQUID_AGENT_ADDRESS=0xabc\nOTHER=1\n');
  assert.deepEqual(X.readTradeEnv(f), { HYPERLIQUID_AGENT_ADDRESS: '0xabc' });
});

test('hlSidecar: unified account adds spot USDC (owner 2026-11-20 deposit landed in spot), mode cached a day', async () => {
  const agent = '0x' + 'd'.repeat(40), master = '0x' + 'e'.repeat(40);
  const f = path.join(process.env.FCOPP_DIR, 'hl_mode_u.json');
  const info = fakeInfo({ userRole: { role: 'agent', data: { user: master } }, userAbstraction: 'unifiedAccount',
    clearinghouseState: { marginSummary: { accountValue: '0' }, withdrawable: '0', assetPositions: [] },
    spotClearinghouseState: { balances: [{ coin: 'USDC', total: '80.3', hold: '0.3' }, { coin: 'HYPE', total: '1', hold: '0' }] } });
  const env = { HYPERLIQUID_AGENT_ADDRESS: agent };
  fs.rmSync(path.join(process.env.FCOPP_DIR, 'hl_master.json'), { force: true });
  const s = await H.hlSidecar({ cmd: 'state', venue: 'hyperliquid' }, { info, env, modeFile: f });
  assert.equal(s.result.mode, 'unifiedAccount'); assert.equal(s.result.equity, 80.3); assert.equal(s.result.available, 80); assert.equal(s.result.spot_usdc, 80.3);
  await H.hlSidecar({ cmd: 'state', venue: 'hyperliquid' }, { info, env, modeFile: f });
  assert.equal(info.calls.filter((c) => c.type === 'userAbstraction').length, 1);
  assert.deepEqual(H.hlUnifiedState({ equity: 5, available: 5, positions: {} }, null, 'default'), { equity: 5, available: 5, positions: {}, mode: 'default' });
});

// fc-plan stage 1 item 4: a malformed HL answer is a failed read (미확인), never equity 0 or "no positions"
test('item 4: hlStateOf and hlUnifiedState throw on a malformed answer, hlSidecar reports ok:false', async () => {
  assert.throws(() => H.hlStateOf(null), /state unknown/);
  assert.throws(() => H.hlStateOf({ marginSummary: {}, assetPositions: [] }), /state unknown/);
  assert.throws(() => H.hlStateOf({ marginSummary: { accountValue: '5' } }), /state unknown/);
  assert.deepEqual(H.hlStateOf({ marginSummary: { accountValue: '0' }, assetPositions: [] }), { equity: 0, available: null, positions: {} });   // a real empty account stays 0
  assert.throws(() => H.hlUnifiedState({ equity: 0, available: 0, positions: {} }, {}, 'unifiedAccount'), /state unknown/);
  const master = '0x' + 'a'.repeat(40), agent = '0x' + 'b'.repeat(40);
  const info = fakeInfo({ userRole: { role: 'agent', data: { user: master } }, userAbstraction: 'default', clearinghouseState: { error: 'odd body' } });
  fs.rmSync(path.join(process.env.FCOPP_DIR, 'hl_master.json'), { force: true });
  const s = await H.hlSidecar({ cmd: 'state', venue: 'hyperliquid' }, { info, env: { HYPERLIQUID_AGENT_ADDRESS: agent }, modeFile: path.join(process.env.FCOPP_DIR, `hlmode-i4-${process.pid}.json`) });
  assert.equal(s.ok, false);
  assert.match(s.error, /state unknown/);
});

test('meta: fresh cache no call; stale cache answers at once with one background refresh; missing cache waits (2026-11-24)', async () => {
  const META2 = { universe: [...META.universe, { name: 'NEW', szDecimals: 0 }] };
  let calls = 0, release;
  const info = () => { calls++; return new Promise((r) => { release = () => r(META2); }); };
  const t0 = 1_000_000_000_000;
  H.setHlMeta(META, t0);
  assert.equal(await H.meta(info, t0 + 60_000), META); assert.equal(calls, 0);
  const stale = t0 + 3600_000;
  assert.equal(await H.meta(info, stale), META); assert.equal(calls, 1);
  assert.equal(await H.meta(info, stale), META); assert.equal(calls, 1, 'one refresh in flight');
  release(); await new Promise((r) => setImmediate(r));
  assert.equal(H.hlMetaCached().meta, META2);
  H.setHlMeta(META, t0);
  const old = H.meta(info, t0 + 48 * 3600_000); assert.equal(calls, 2);
  release(); assert.equal(await old, META2);
});
