import test from 'node:test';
import assert from 'node:assert/strict';
import { trigPlan, syncTriggers, TRIG } from '../lib/fcopp/direxec.mjs';

const lim = { stop_bps: 300 };
const pos = (o = {}) => ({ coin: 'ETH', side: 1, size: 1, px: 100, ...o });

test('trigPlan: a long gets a sell stop wider than the bot stop', () => {
  const { place, cancel } = trigPlan({ open: { ETH: pos() } }, lim, 0);
  assert.equal(cancel.length, 0);
  assert.equal(place[0].side, 'sell');
  assert.equal(place[0].dist_bps, 300 + TRIG.pad_bps);
  assert.ok(Math.abs(place[0].trig_px - 96) < 1e-9);
});

test('trigPlan: a short with a wider cell stop uses the cell stop plus pad, buy side above', () => {
  const { place } = trigPlan({ open: { ETH: pos({ side: -1, stop: 105 }) } }, lim, 0);
  assert.equal(place[0].side, 'buy');
  assert.equal(place[0].dist_bps, 600);
  assert.ok(Math.abs(place[0].trig_px - 106) < 1e-9);
});

test('trigPlan: closed coin cancels, resize cancels and replaces, recent error waits', () => {
  const book = { open: { ETH: pos({ size: 0.5 }), SOL: pos({ coin: 'SOL' }) }, trigs: { BTC: { id: '1' }, ETH: { id: '2', size: 1 }, SOL: { err_at: 1000 } } };
  const { place, cancel } = trigPlan(book, lim, 2000);
  assert.deepEqual(cancel.map((c) => [c.coin, c.why]).sort(), [['BTC', 'closed'], ['ETH', 'resize']]);
  assert.deepEqual(place.map((p) => p.coin), ['ETH']);
  assert.deepEqual(trigPlan(book, lim, 1000 + TRIG.retry_ms).place.map((p) => p.coin).sort(), ['ETH', 'SOL']);
});

test('syncTriggers: stores placed ids, drops cancelled, keeps errors out of the book id', async () => {
  const book = { open: { ETH: pos() }, trigs: { BTC: { id: '9', sym: 'BTC' } } };
  const calls = [];
  const call = async (req) => {
    calls.push(req);
    if (req.cmd === 'trigcancel') return { ok: true, result: [{ status: 'gone' }] };
    return { ok: true, result: [{ status: 'placed', id: '77', trig_px: '96', size: '1' }] };
  };
  const out = await syncTriggers({ book, V: 'lighter', call, now: 5, lim, off: false });
  assert.deepEqual(calls.map((c) => c.cmd), ['trigcancel', 'trigger']);
  assert.equal(book.trigs.BTC, undefined);
  assert.equal(book.trigs.ETH.id, '77');
  assert.equal(out.placed.length, 1);
  const bad = { open: { ETH: pos() } };
  const o2 = await syncTriggers({ book: bad, V: 'lighter', call: async () => ({ ok: false, error: 'boom' }), now: 5, lim, off: false });
  assert.equal(bad.trigs.ETH.id, undefined);
  assert.equal(bad.trigs.ETH.err_at, 5);
  assert.equal(o2.errors.length, 1);
});

test('syncTriggers: off switch does nothing', async () => {
  const book = { open: { ETH: pos() } };
  const out = await syncTriggers({ book, V: 'lighter', call: async () => { throw new Error('no call'); }, off: true });
  assert.equal(out.placed.length, 0);
});
