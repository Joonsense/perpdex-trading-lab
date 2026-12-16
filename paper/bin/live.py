#!/usr/bin/env python3
"""Live tracker (PAPER ONLY). Public WebSocket prices and trades -> 1-second state, live paper plan tracking, judgement every minute.

  python bin/live.py run     long-running (launchd com.swan.paper.live)
  python bin/live.py once    connect for ~20 s, print the snapshot, write nothing (check)

Base price = Hyperliquid; Lighter, Binance / Bybit / OKX perps and Binance spot are read next to it (lib/live/feed.py).
Writes state/live/now.json (every 2 s), state/live/minute.jsonl (one row per coin per minute), state/learn/judge.json (every 60 s)
and state/learn/plans.json (this process owns the plans: judge adds and reviews them, live ticks fill / stop / take profit them).
No keys, no account, no order endpoint: nothing here can send an order. Shadow, the engines and zoo never read these files.
"""
from __future__ import annotations
import asyncio, importlib.util, json, os, sys, threading, time, traceback
import pandas as pd
import websockets

SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from live import feed as F          # noqa: E402
from learn import plan as PL        # noqa: E402

LIVE = False
_spec = importlib.util.spec_from_file_location("learn_cli", os.path.join(SW, "bin", "learn.py"))
LRN = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(LRN)
OUT = f"{SW}/state/live"; os.makedirs(OUT, exist_ok=True)
PLANS = f"{SW}/state/learn/plans.json"
JUDGE_EVERY = 60
ZOO_STATE = f"{SW}/state/zoo/state.json"   # a new zoo cycle -> judge at once (2026-10-30 owner: fade signal lag, lib/lab/latency.py)
EMERGENCY_S = 120          # no live price for an entered plan this long -> paper emergency exit


JOURNAL = f"{SW}/state/learn/live_journal.jsonl"   # the learn job dates a zoo entry here; a signal needs that date (2026-11-01)


def zoo_mtime() -> tuple:
    """zoo state and the live journal: either changing means a signal may be new, judge at once."""
    out = []
    for p in (ZOO_STATE, JOURNAL):
        try: out.append(os.path.getmtime(p))
        except OSError: out.append(None)
    return tuple(out)


def okx_ctval(coins) -> dict:
    """OKX contract value per coin (public instruments endpoint, once at start). Failure -> {} (OKX flow then stays null)."""
    import urllib.request
    try:
        rq = urllib.request.Request("https://www.okx.com/api/v5/public/instruments?instType=SWAP", headers={"User-Agent": "swan-paper/1 (read-only)"})
        d = json.load(urllib.request.urlopen(rq, timeout=10))["data"]
        return {x["instId"][:-len("-USDT-SWAP")]: float(x["ctVal"]) for x in d if x["instId"] in {f"{c}-USDT-SWAP" for c in coins}}
    except Exception as e:   # noqa: BLE001
        log(f"okx ctVal: {type(e).__name__}: {e}"); return {}


def log(m): print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {m}", flush=True)


class Runner:
    def __init__(self, write=True):
        self.write = write
        self.book = F.Book(LRN.COINS)
        self.lock = threading.Lock()
        self.plans = (LRN._j(PLANS, {}) or {}).get("plans", {}) if write else {}
        for p in self.plans.values():
            if p["state"] not in PL.DONE: self.book.add_coin(p["symbol"])
        self.st = {}                   # judge cache (15m frames); never the learn job's state file
        self.dirty = False; self.last_minute = int(time.time() // 60); self.judge_info = dict(last=None, ok=None, secs=None, error=None)
        self.no_price_since = {}

    # ---------- feeds ----------
    async def _ws(self, name, url, subs, handler, ping=None):
        back = 1
        while True:
            try:
                async with websockets.connect(url, open_timeout=15, ping_interval=20, ping_timeout=20, max_size=2 ** 22) as ws:
                    self.book.feeds[name]["connects"] += 1; back = 1
                    for s in subs: await ws.send(json.dumps(s))
                    last_ping = time.time()
                    async for raw in ws:
                        try: handler(raw, time.time())
                        except (ValueError, KeyError, TypeError) as e: self.book.feeds[name]["errors"] += 1; self.book.feeds[name]["last_error"] = f"parse {e}"
                        if ping and time.time() - last_ping > 20: await ws.send(ping if isinstance(ping, str) else json.dumps(ping)); last_ping = time.time()
            except Exception as e:   # noqa: BLE001 - reconnect on anything, record it
                f = self.book.feeds[name]; f["errors"] += 1; f["last_error"] = f"{type(e).__name__}: {e}"[:200]
                log(f"{name} feed: {f['last_error']} (reconnect in {back}s)")
            await asyncio.sleep(back); back = min(back * 2, 60)

    def feeds(self):
        coins = self.book.coins
        hl = ([{"method": "subscribe", "subscription": {"type": "allMids"}}] + [{"method": "subscribe", "subscription": {"type": "trades", "coin": c}} for c in coins]
              + [{"method": "subscribe", "subscription": {"type": "activeAssetCtx", "coin": c}} for c in coins]
              + [{"method": "subscribe", "subscription": {"type": "bbo", "coin": c}} for c in coins])      # 2026-10-24: base price ~0.14 s fresh, allMids is 5 s
        spot = F.SPOT_WS + "?streams=" + "/".join(f"{c.lower()}usdt@bookTicker" for c in coins)
        bn = F.BINANCE_WS + "?streams=" + "/".join(f"{c.lower()}usdt@depth5@500ms" for c in coins)
        bnm = F.BINANCE_MKT_WS + "?streams=" + "/".join(f"{c.lower()}usdt@{k}" for c in coins for k in ("aggTrade", "markPrice@1s"))
        topics = [f"{k}.{c}USDT" for c in coins for k in ("tickers", "publicTrade")]
        by = [{"op": "subscribe", "args": topics[i:i + 10]} for i in range(0, len(topics), 10)]
        ok = [{"op": "subscribe", "args": [{"channel": k, "instId": f"{c}-USDT-SWAP"} for c in coins for k in ("tickers", "trades", "funding-rate", "open-interest")]}]
        self.book.ctval.update(okx_ctval(coins))
        return [self._ws("hyperliquid", F.HL_WS, hl, self.book.on_hl, ping={"method": "ping"}),
                self._ws("lighter", F.LIGHTER_WS, [{"type": "subscribe", "channel": "market_stats/all"}], self.book.on_lighter),
                self._ws("spot", spot, [], self.book.on_spot),
                self._ws("binance", bn, [], self.book.on_binance),
                self._ws("binance", bnm, [], self.book.on_binance),          # trades and funding come on the /market path
                self._ws("bybit", F.BYBIT_WS, by, self.book.on_bybit, ping={"op": "ping"}),
                self._ws("okx", F.OKX_WS, ok, self.book.on_okx, ping="ping")]

    # ---------- every second ----------
    def tick(self, now):
        self.book.sample(now)
        at = pd.Timestamp(now, unit="s", tz="UTC")
        with self.lock:
            for pid, p in self.plans.items():
                if p["state"] in PL.DONE: continue
                px, src = self.book.price(p["symbol"], now, p.get("venue", "lighter"))
                if px is None:
                    t0 = self.no_price_since.setdefault(pid, now)
                    if p["state"] != "pending" and now - t0 >= EMERGENCY_S:
                        PL.step_tick(p, at, p.get("mark") or p["entry"], f"실시간 가격 {EMERGENCY_S}초 넘게 끊김"); self.dirty = True
                    continue
                self.no_price_since.pop(pid, None)
                before = (p["state"], p.get("stop"), p.get("mark"))
                PL.step_tick(p, at, px); p["price_source"] = src
                if (p["state"], p.get("stop"), p.get("mark")) != before: self.dirty = True
        OP = sys.modules.get("learn.orderprog")                    # order programs in shadow (lib/learn/orderprog.py, reloaded with learn.*)
        if OP is None:
            import importlib; OP = importlib.import_module("learn.orderprog")
        OP.tick(now, lambda c: (lambda l: dict(bid=l.get("bid"), ask=l.get("ask"), ts=l.get("ts"), mark=l.get("mark")) if l else None)(self.book.lt.get(c)))

    def flush(self, now):
        if not self.write: return
        snap = self.book.snapshot(now)
        with self.lock:
            active = [dict(id=k, symbol=p["symbol"], side=p["side"], state=p["state"], mark=p.get("mark"), unrealized_r=p.get("unrealized_r"),
                           realized_r=p.get("realized_r")) for k, p in self.plans.items() if p["state"] not in PL.DONE]
            if self.dirty:
                keep = dict(sorted(self.plans.items(), key=lambda kv: kv[1]["created"])[-200:])
                LRN.jdump(dict(at=str(pd.Timestamp(now, unit="s", tz="UTC")), owner="live", plans=keep), PLANS); self.dirty = False
        LRN.jdump(dict(at=now, at_iso=str(pd.Timestamp(now, unit="s", tz="UTC")), live_trading=LIVE, stale_after_s=F.STALE_S,
                       feeds=self.book.health(now), coins=snap, plans_active=active, judge=self.judge_info), f"{OUT}/now.json")
        m = int(now // 60)
        if m != self.last_minute:                               # the start minute is skipped: the process before wrote it, or its flow is partial (2026-11-01: 3 restarts, 18 duplicate rows)
            self.last_minute = m
            with open(f"{OUT}/minute.jsonl", "a") as fh:
                for c, x in snap.items():
                    fh.write(json.dumps(dict(at=m * 60, coin=c, **{k: x[k] for k in ("hl_mid", "lighter_mid", "spot_mid", "lighter_hl_bp", "spot_premium_bp",
                                                                                     "ofi_1m", "flow_usd_1m", "trades_1m", "lighter_spread_bp", "lighter_oi",
                                                                                     "consensus_mid", "hl_vs_consensus_bp", "venues_fresh", "ofi_5m_all", "vol_5m_all_usd",
                                                                                     "hl_vol_share", "hl_funding_h", "others_funding_h_median", "funding_gap_h")},
                                             venues={v: {k: r.get(k) for k in ("mid", "dev_bp", "vol_5m_usd", "ofi_5m", "funding_h", "oi_usd")} for v, r in (x.get("venues") or {}).items()}), default=str) + "\n")

    def reload_if_changed(self):
        """Pick up edited judgement code (bin/learn.py, lib/learn/*.py, lib/live/feed.py) without restarting the process."""
        global LRN
        import glob, importlib
        files = [os.path.join(SW, "bin", "learn.py")] + glob.glob(os.path.join(SW, "lib", "learn", "*.py")) + [os.path.join(SW, "lib", "live", "feed.py")]
        sig = max(os.path.getmtime(f) for f in files)
        if getattr(self, "_code_mtime", None) is None: self._code_mtime = sig; return
        if sig <= self._code_mtime: return
        with self.lock:
            for name in [m for m in list(sys.modules) if m.startswith("learn.")] + ["live.feed"]:
                try: importlib.reload(sys.modules[name])
                except Exception as e: log(f"reload {name}: {type(e).__name__}: {e}")   # noqa: BLE001
            spec = importlib.util.spec_from_file_location("learn_cli", os.path.join(SW, "bin", "learn.py"))
            m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); LRN = m
            self.book.__class__ = F.Book                         # same state, new methods
        self._code_mtime = sig; log("code changed: judgement modules reloaded")

    def judge(self):
        t = time.time()
        try:
            self.reload_if_changed()
            LRN.judge(self.st, live=dict(at=t, snap=self.book.snapshot(t)), plans=self.plans, lock=self.lock)
            with self.lock:
                for p in self.plans.values():
                    if p["state"] not in PL.DONE: self.book.add_coin(p["symbol"])
                self.dirty = True
            self.judge_info = dict(last=t, ok=True, secs=round(time.time() - t, 1), error=None)
        except Exception as e:   # noqa: BLE001
            self.judge_info = dict(last=t, ok=False, secs=round(time.time() - t, 1), error=f"{type(e).__name__}: {e}"[:300])
            log("judge failed: " + traceback.format_exc()[-800:])

    async def loop(self):
        await asyncio.sleep(5)                                  # let the feeds fill
        nxt_flush = nxt_judge = 0.0; nxt_log = time.time() + 300; running = None; zoo_m = zoo_mtime()
        while True:
            now = time.time()
            self.tick(now)
            zm = zoo_mtime()
            if zm != zoo_m: zoo_m = zm; nxt_judge = 0.0                  # fresh zoo signals: do not wait for the 60 s timer
            if now >= nxt_flush: self.flush(now); nxt_flush = now + 2
            if now >= nxt_judge and (running is None or running.done()):
                running = asyncio.ensure_future(asyncio.to_thread(self.judge)); nxt_judge = now + JUDGE_EVERY
            if now >= nxt_log:
                h = self.book.health(now); nxt_log = now + 300
                log("feeds " + ", ".join(f"{k} {'ok' if v['ok'] else 'STALE'} {v['msgs']}msg" for k, v in h.items()) +
                    f" · plans active {sum(p['state'] not in PL.DONE for p in self.plans.values())} · judge {self.judge_info.get('ok')}")
            await asyncio.sleep(1 - time.time() % 1)


async def run():
    r = Runner(); log(f"live tracker start (LIVE={LIVE}) coins {r.book.coins}")
    await asyncio.gather(*r.feeds(), r.loop())


async def once():
    r = Runner(write=False); tasks = [asyncio.ensure_future(x) for x in r.feeds()]
    for _ in range(20):
        await asyncio.sleep(1); r.book.sample(time.time())
    now = time.time(); print(json.dumps(dict(feeds=r.book.health(now), coins=r.book.snapshot(now)), indent=1, default=str))
    for t in tasks: t.cancel()


if __name__ == "__main__":
    asyncio.run(once() if sys.argv[1:] == ["once"] else run())
