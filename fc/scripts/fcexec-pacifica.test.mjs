// Pacifica sidecar fixtures (owner 2026-11-22): signing, fill normalization and the fill read of an IOC, all offline.
// Runs scripts/fcexec/fcexec.py functions through uv with a throwaway key; no venue call (http_raw is replaced).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'fcexec');
const UV = process.env.FCEXEC_UV || ['/opt/homebrew/bin/uv', path.join(os.homedir(), '.local', 'bin', 'uv'), '/usr/local/bin/uv'].find((p) => fs.existsSync(p)) || 'uv';
const py = (code) => JSON.parse(execFileSync(UV, ['run', '--quiet', '--project', DIR, 'python', '-c', code], { cwd: DIR, encoding: 'utf8', env: { ...process.env, FCEXEC_SEND: '0' } }));

const PRE = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(DIR)})
import fcexec as F
from solders.keypair import Keypair
import base58
from solders.signature import Signature
main, agent = Keypair(), Keypair()
os.environ.update({"PACIFICA_WALLET": str(main.pubkey()), "PACIFICA_AGENT_WALLET": str(agent.pubkey()), "PACIFICA_AGENT_PRIVATE": str(agent)})
os.environ.pop("PACIFICA_WALLET_PRIVATE", None)
`;

test('pacifica signing: agent signs sorted JSON, body carries account + agent_wallet, signature verifies', () => {
  const r = py(PRE + `
kp, ag = F.pc_signer()
b = F.pc_body(kp, ag, "create_order", {"symbol": "BTC", "side": "bid", "amount": "0.0002", "price": "61000", "tif": "IOC", "reduce_only": False, "client_order_id": "u"}, ts=1700000000000)
msg = json.dumps(F.pc_sorted({"timestamp": 1700000000000, "expiry_window": 5000, "type": "create_order", "data": {k: b[k] for k in ["symbol","side","amount","price","tif","reduce_only","client_order_id"]}}), separators=(",", ":"))
ok = Signature.from_bytes(base58.b58decode(b["signature"])).verify(agent.pubkey(), msg.encode())
print(json.dumps({"ok": ok, "acct": b["account"] == str(main.pubkey()), "agent": b["agent_wallet"] == str(agent.pubkey()), "keys": sorted(b), "msg0": msg[:40]}))
`);
  assert.equal(r.ok, true); assert.equal(r.acct, true); assert.equal(r.agent, true);
  assert.deepEqual(r.keys, ['account', 'agent_wallet', 'amount', 'client_order_id', 'expiry_window', 'price', 'reduce_only', 'side', 'signature', 'symbol', 'tif', 'timestamp']);
  assert.match(r.msg0, /^\{"data":\{"amount":/);   // keys sorted at every level
});

test('pacifica signer: a key that does not match the agent wallet is refused', () => {
  const r = py(PRE + `
os.environ["PACIFICA_AGENT_WALLET"] = str(Keypair().pubkey())
try:
    F.pc_signer(); print(json.dumps({"err": None}))
except ValueError as e:
    print(json.dumps({"err": str(e)}))
`);
  assert.match(r.err, /does not match/);
});

test('pacifica fills: rows normalize to the sidecar fill shape (field names are a hypothesis until the first real fill)', () => {
  const r = py(PRE + `
rows = [{"history_id": 11, "order_id": 5, "client_order_id": "c1", "symbol": "BTC", "amount": "0.0002", "price": "61000", "fee": "0.00488", "pnl": "0", "event_type": "fulfill_taker", "side": "open_long", "created_at": 1700000000000, "cause": "normal"},
        {"history_id": 12, "order_id": 6, "symbol": "ETH", "amount": "0.01", "price": "2000", "fee": "0.008", "pnl": "-0.5", "event_type": "fulfill_maker", "side": "close_long", "created_at": 1700000001000, "cause": "market_liquidation"}]
print(json.dumps([F.pc_fill_row(x) for x in rows], default=str))
`);
  assert.equal(r[0].fill_id, '11'); assert.equal(r[0].side, 'buy'); assert.equal(r[0].is_taker, true); assert.equal(r[0].kind, 'trade'); assert.equal(Number(r[0].usd), 12.2);
  assert.equal(r[1].side, 'sell'); assert.equal(r[1].is_taker, false); assert.equal(r[1].kind, 'liquidation'); assert.equal(r[1].client_id, null);
});

test('pacifica IOC: fill read from order history, else position change, else unknown (never a guessed 0)', () => {
  const r = py(PRE + `
F.time.sleep = lambda s: None
MK = {"BTC": {"size_step": F.Decimal("0.00001"), "px_step": F.Decimal("1"), "min_size": F.Decimal(0), "min_notional": F.Decimal(10), "max_lev": 50}}
F.pacifica_markets = lambda syms: MK
def run(hist, pos_after, hist_fails=False):
    seq = {"pos": 0}
    def raw(method, url, headers=None, data=None):
        if "/orders/create" in url:
            return 200, {"success": True, "data": {"order_id": 77}}
        if "/orders/history" in url:
            if hist_fails: return 500, {"success": False}
            return 200, {"success": True, "data": hist}
        if "/positions" in url:
            seq["pos"] += 1
            return 200, {"success": True, "data": [] if seq["pos"] == 1 else pos_after}
        raise AssertionError(url)
    F.http_raw = raw
    o = {"sym": "BTC", "side": "buy", "size": "0.0002", "limit_px": "61000", "reduce_only": False, "client_id": "c1"}
    return F.pacifica_orders([o], True)[0]
a = run([{"order_id": 77, "order_status": "filled", "filled_amount": "0.0002", "average_filled_price": "60990"}], [])
b = run([], [{"symbol": "BTC", "side": "bid", "amount": "0.0002", "entry_price": "60990"}])
c = run([{"order_id": 77, "order_status": "cancelled", "filled_amount": "0"}], [])
d = run([], None, hist_fails=True)
print(json.dumps([a, b, c, d], default=str))
`);
  const [a, b, c, d] = r;
  assert.equal(a.filled, '0.0002'); assert.equal(a.avg_px, '60990'); assert.equal(a.fill_src, 'order_read');
  assert.equal(b.filled, '0.0002'); assert.equal(b.avg_px, null); assert.equal(b.fill_src, 'position_delta');
  assert.equal(c.filled, '0'); assert.equal(c.fill_src, 'order_read');
  assert.equal(d.filled, null); assert.equal(d.fill_src, 'unknown');   // exec.mjs / direxec.mjs treat this as 결과 모름
});
