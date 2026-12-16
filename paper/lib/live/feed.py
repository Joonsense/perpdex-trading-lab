"""Live market state from public WebSocket feeds. READ ONLY: public market data, no keys, no account, no order endpoint.

BASE PRICE = Hyperliquid (owner 2026-10-21): plans are priced, filled, stopped and marked on the fresh HL mid only. The other
venues are inputs next to it (price agreement, volume, order flow, funding, open interest), never the plan price.

Feeds
  hyperliquid  wss://api.hyperliquid.xyz/ws          allMids (perp mids) + trades per coin (side = taker side, B buy / A sell)
               + activeAssetCtx per coin (funding per hour, open interest in coins, 24h notional volume, mark, premium)
  binance      wss://fstream.binance.com/stream      USDT perps: <coin>usdt@depth5@500ms (best bid / ask)
               wss://fstream.binance.com/market/stream  @aggTrade (m = buyer is maker = taker sell), @markPrice@1s (funding per 8 h)
  bybit        wss://stream.bybit.com/v5/public/linear  tickers.<COIN>USDT (snapshot then deltas, merged) + publicTrade
  okx          wss://ws.okx.com:8443/ws/v5/public   tickers / trades / funding-rate / open-interest on <COIN>-USDT-SWAP;
               trade size is in contracts: x ctVal (public instruments endpoint, read once at start; no ctVal -> no OKX flow)
  lighter      wss://mainnet.zklighter.elliot.ai/stream  market_stats/all (mid, best bid/ask, mark, index, open interest)
  binance spot wss://stream.binance.com:9443/stream   <coin>usdt@bookTicker (spot is quoted in USDT, the perps in USD: the spot
               premium includes the USDT/USD rate, a few bp; shown as is, not corrected)
Derived per coin (snapshot): mids, Lighter - HL bp, HL - spot bp, every perp venue's mid vs HL in bp, the consensus mid
(median of the fresh perp mids, HL included; USDT-quoted perps include the USDT/USD rate, a few bp, not corrected),
HL - consensus bp, 5-minute traded notional per venue and HL's share of it, order flow imbalance over all venues together,
HL funding vs the median of the others (per hour), returns over 1 / 5 / 15 minutes from 1-second HL samples,
order flow imbalance (taker buy - taker sell) / (buy + sell) notional over 1 and 5 minutes, ages of every input.
A value whose input is older than STALE_S is reported as null with the reason, never carried forward silently.
"""
from __future__ import annotations
import json, time
from collections import deque

LIVE = False
STALE_S = 15.0
BBO_PREFER_S = 3.0      # HL allMids comes every 5 s, bbo (best bid / offer) every ~0.14 s (measured 2026-10-24): allMids only fills a gap
HIST_S = 3600
FLOW_S = 900
HL_WS = "wss://api.hyperliquid.xyz/ws"
LIGHTER_WS = "wss://mainnet.zklighter.elliot.ai/stream"
SPOT_WS = "wss://stream.binance.com:9443/stream"
BINANCE_WS = "wss://fstream.binance.com/stream"                 # book (depth5)
BINANCE_MKT_WS = "wss://fstream.binance.com/market/stream"      # aggTrade, markPrice (not served on /stream, checked 2026-10-21)
BYBIT_WS = "wss://stream.bybit.com/v5/public/linear"
OKX_WS = "wss://ws.okx.com:8443/ws/v5/public"
EXT = ("binance", "bybit", "okx")                 # real-time perp venues next to HL and Lighter (the biggest perp volume)


def _f(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


class Book:
    def __init__(self, coins):
        self.coins = list(coins)
        self.hl, self.lt, self.sp = {}, {}, {}                       # coin -> dict(mid, ts, ...)
        self.hist = {c: deque(maxlen=HIST_S + 60) for c in self.coins}   # (sec, hl mid)
        self.flow = {c: deque() for c in self.coins}                 # (ts, signed usd)
        self.hlx = {}                                                # coin -> HL funding / OI / volume context
        self.px = {v: {} for v in EXT}                               # venue -> coin -> dict(mid, bid, ask, funding_h, oi_usd, ts)
        self.vflow = {v: {c: deque() for c in self.coins} for v in EXT}
        self.ctval = {}                                              # OKX contract value per coin
        self.feeds = {k: dict(msgs=0, last=None, connects=0, errors=0, last_error=None) for k in ("hyperliquid", "lighter", "spot") + EXT}

    def _ensure(self):
        """An object made by older code (hot reload swaps the class, keeps the state) gets the newer fields empty."""
        if not hasattr(self, "hlx"): self.hlx = {}
        if not hasattr(self, "px"): self.px = {v: {} for v in EXT}
        if not hasattr(self, "vflow"): self.vflow = {v: {c: deque() for c in self.coins} for v in EXT}
        if not hasattr(self, "ctval"): self.ctval = {}
        for v in EXT:
            self.feeds.setdefault(v, dict(msgs=0, last=None, connects=0, errors=0, last_error=None))
            self.px.setdefault(v, {}); self.vflow.setdefault(v, {})
            for c in self.coins: self.vflow[v].setdefault(c, deque())

    def add_coin(self, c):
        self._ensure()
        if c not in self.coins:
            self.coins.append(c); self.hist[c] = deque(maxlen=HIST_S + 60); self.flow[c] = deque()
            for v in EXT: self.vflow[v][c] = deque()

    def _seen(self, feed, now):
        f = self.feeds[feed]; f["msgs"] += 1; f["last"] = now

    # ---------- parsers (one raw message each) ----------
    def on_hl(self, raw: str, now: float):
        m = json.loads(raw); ch = m.get("channel")
        if ch == "allMids":
            self._seen("hyperliquid", now)
            for c, v in ((m.get("data") or {}).get("mids") or {}).items():
                h = self.hl.get(c)
                if h and h.get("src") == "bbo" and now - h["ts"] < BBO_PREFER_S: continue      # a fresher best bid / offer is in hand
                if c in self.hist and _f(v): self.hl[c] = dict(mid=float(v), ts=now)
        elif ch == "bbo":
            self._seen("hyperliquid", now)
            d = m.get("data") or {}; c = d.get("coin"); lv = d.get("bbo") or []
            bid = _f((lv[0] or {}).get("px")) if len(lv) > 0 and lv[0] else None
            ask = _f((lv[1] or {}).get("px")) if len(lv) > 1 and lv[1] else None
            if c in self.hist and bid and ask and ask >= bid: self.hl[c] = dict(mid=(bid + ask) / 2, bid=bid, ask=ask, ts=now, src="bbo")
        elif ch == "trades":
            self._seen("hyperliquid", now)
            for t in m.get("data") or []:
                c = t.get("coin")
                if c not in self.flow: continue
                px, sz = _f(t.get("px")), _f(t.get("sz"))
                if px is None or sz is None: continue
                ts = (t.get("time") or now * 1000) / 1000
                self.flow[c].append((ts, px * sz * (1 if t.get("side") == "B" else -1)))
        elif ch == "activeAssetCtx":
            self._seen("hyperliquid", now)
            d = m.get("data") or {}; c = d.get("coin"); x = d.get("ctx") or {}
            if c in self.hist:
                mk = _f(x.get("markPx")); oi = _f(x.get("openInterest"))
                self.hlx[c] = dict(funding_h=_f(x.get("funding")), oi_usd=oi * mk if oi is not None and mk else None, vol24h_usd=_f(x.get("dayNtlVlm")),
                                   mark=mk, premium=_f(x.get("premium")), ts=now)

    def on_lighter(self, raw: str, now: float):
        m = json.loads(raw)
        if not str(m.get("channel", "")).startswith("market_stats"): return
        self._seen("lighter", now)
        for x in (m.get("market_stats") or {}).values():
            c = x.get("symbol")                                  # every market, not only tracked coins: the order program
            if not c: continue                                   # follows extra-coin programs on this quote (2026-10-30)
            bid, ask, mid = _f(x.get("best_bid_price")), _f(x.get("best_ask_price")), _f(x.get("mid_price"))
            if not mid and bid and ask: mid = (bid + ask) / 2
            if mid: self.lt[c] = dict(mid=mid, bid=bid, ask=ask, mark=_f(x.get("mark_price")), index=_f(x.get("index_price")),
                                      oi=_f(x.get("open_interest")), ts=now)

    def on_spot(self, raw: str, now: float):
        m = json.loads(raw); d = m.get("data") or m
        s = str(d.get("s", ""))
        if not s.endswith("USDT"): return
        c = s[:-4]
        if c not in self.hist: return
        b, a = _f(d.get("b")), _f(d.get("a"))
        if b and a: self._seen("spot", now); self.sp[c] = dict(mid=(b + a) / 2, ts=now)

    def _ext(self, v, c, now, **kw):
        d = self.px[v].setdefault(c, {}); d.update({k: x for k, x in kw.items() if x is not None})
        if d.get("bid") and d.get("ask"): d["mid"] = (d["bid"] + d["ask"]) / 2; d["ts"] = now
        self._seen(v, now)

    def _trade(self, v, c, ts, usd):
        if c in self.vflow[v]: self.vflow[v][c].append((ts, usd))

    def on_binance(self, raw: str, now: float):
        d = (json.loads(raw).get("data") or {}); s = str(d.get("s", ""))
        c = s[:-4] if s.endswith("USDT") else None
        if c not in self.hist:
            return
        e = d.get("e")
        if e == "depthUpdate" or ("b" in d and isinstance(d.get("b"), list)):
            b, a = d.get("b") or [], d.get("a") or []
            if b and a: self._ext("binance", c, now, bid=_f(b[0][0]), ask=_f(a[0][0]))
        elif e == "aggTrade":
            px, q = _f(d.get("p")), _f(d.get("q"))
            if px and q: self._seen("binance", now); self._trade("binance", c, (d.get("T") or now * 1000) / 1000, px * q * (-1 if d.get("m") else 1))
        elif e == "markPriceUpdate":
            r = _f(d.get("r"))
            self.px["binance"].setdefault(c, {})["funding_h"] = None if r is None else r / 8; self.px["binance"][c]["mark"] = _f(d.get("p")); self._seen("binance", now)

    def on_bybit(self, raw: str, now: float):
        m = json.loads(raw); tp = str(m.get("topic", ""))
        if tp.startswith("tickers."):
            d = m.get("data") or {}; s = str(d.get("symbol", "")); c = s[:-4] if s.endswith("USDT") else None
            if c not in self.hist: return
            fr = _f(d.get("fundingRate")); iv = _f(d.get("fundingIntervalHour")) or self.px["bybit"].get(c, {}).get("_iv") or 8.0
            self._ext("bybit", c, now, bid=_f(d.get("bid1Price")), ask=_f(d.get("ask1Price")), mark=_f(d.get("markPrice")),
                      oi_usd=_f(d.get("openInterestValue")), _iv=iv, funding_h=None if fr is None else fr / iv)
        elif tp.startswith("publicTrade."):
            for t in m.get("data") or []:
                s = str(t.get("s", "")); c = s[:-4] if s.endswith("USDT") else None
                px, q = _f(t.get("p")), _f(t.get("v"))
                if c in self.hist and px and q:
                    self._seen("bybit", now); self._trade("bybit", c, (t.get("T") or now * 1000) / 1000, px * q * (1 if t.get("S") == "Buy" else -1))

    def on_okx(self, raw: str, now: float):
        if raw == "pong": return
        m = json.loads(raw); a = m.get("arg") or {}; ch = a.get("channel"); iid = str(a.get("instId", ""))
        c = iid[:-len("-USDT-SWAP")] if iid.endswith("-USDT-SWAP") else None
        if c not in self.hist or not m.get("data"): return
        for d in m["data"]:
            if ch == "tickers": self._ext("okx", c, now, bid=_f(d.get("bidPx")), ask=_f(d.get("askPx")))
            elif ch == "funding-rate":
                fr = _f(d.get("fundingRate")); t0, t1 = _f(d.get("fundingTime")), _f(d.get("nextFundingTime"))
                iv = (t1 - t0) / 3.6e6 if t0 and t1 and t1 > t0 else 8.0
                self.px["okx"].setdefault(c, {})["funding_h"] = None if fr is None else fr / iv; self._seen("okx", now)
            elif ch == "open-interest": self.px["okx"].setdefault(c, {})["oi_usd"] = _f(d.get("oiUsd")); self._seen("okx", now)
            elif ch == "trades":
                px, sz, cv = _f(d.get("px")), _f(d.get("sz")), self.ctval.get(c)
                if px and sz and cv: self._seen("okx", now); self._trade("okx", c, (_f(d.get("ts")) or now * 1000) / 1000, px * sz * cv * (1 if d.get("side") == "buy" else -1))

    # ---------- 1-second sampling and snapshot ----------
    def sample(self, now: float):
        self._ensure(); sec = int(now)
        for c in self.coins:
            h = self.hl.get(c)
            if h and now - h["ts"] <= STALE_S:
                q = self.hist[c]
                if not q or q[-1][0] != sec: q.append((sec, h["mid"]))
            for fq in [self.flow[c]] + [self.vflow[v][c] for v in EXT if c in self.vflow[v]]:
                while fq and fq[0][0] < now - FLOW_S: fq.popleft()

    def _ret(self, c, now, s):
        q = self.hist[c]
        if not q or now - q[-1][0] > STALE_S: return None
        old = next((p for t, p in list(q) if t >= now - s), None)
        first = q[0][0]
        if old is None or first > now - s + 5: return None                  # not enough history yet
        return q[-1][1] / old - 1

    def _ofi(self, c, now, s):
        xs = [v for t, v in list(self.flow[c]) if t >= now - s]   # list(): copied in C under the GIL, feed threads append meanwhile
        tot = sum(abs(v) for v in xs)
        return (None if not xs or tot <= 0 else round(sum(xs) / tot, 4)), round(sum(xs), 2), len(xs)

    def price(self, c, now, venue=None):
        """Plan price: the fresh Hyperliquid mid only (owner 2026-10-21: HL is the base). `venue` (where a plan's costs are
        counted) does not change the price. Stale HL -> None: the plan waits / emergency rules apply, never another venue's price."""
        d = self.hl.get(c)
        if d and now - d["ts"] <= STALE_S: return d["mid"], "hyperliquid"
        return None, None

    def venues(self, c, now) -> dict:
        """Every venue next to HL for one coin: mid vs HL, spread, 5-minute flow, funding per hour, OI; and the consensus."""
        fresh = lambda d: bool(d) and d.get("ts") is not None and now - d["ts"] <= STALE_S
        h, l = self.hl.get(c), self.lt.get(c); hm = h["mid"] if fresh(h) else None
        hx = self.hlx.get(c) if fresh(self.hlx.get(c)) or (self.hlx.get(c) and now - self.hlx[c]["ts"] <= 120) else None
        flows = {"hyperliquid": [v for t, v in list(self.flow[c]) if t >= now - 300]}
        rows = dict(hyperliquid=dict(mid=hm, dev_bp=0.0 if hm else None, funding_h=(hx or {}).get("funding_h"), oi_usd=(hx or {}).get("oi_usd"),
                                     vol24h_usd=(hx or {}).get("vol24h_usd"), age_s=None if not h else round(now - h["ts"], 1)),
                    lighter=dict(mid=l["mid"] if fresh(l) else None, dev_bp=round((l["mid"] / hm - 1) * 1e4, 2) if fresh(l) and hm else None,
                                 funding_h=None, oi_usd=(l or {}).get("oi") if fresh(l) else None, age_s=None if not l else round(now - l["ts"], 1),
                                 vol_5m_usd=None, ofi_5m=None, trades_5m=None))           # Lighter market_stats has no trades: no flow
        for v in EXT:
            d = self.px[v].get(c) or {}; ok = fresh(d)
            rows[v] = dict(mid=d.get("mid") if ok else None, dev_bp=round((d["mid"] / hm - 1) * 1e4, 2) if ok and hm else None,
                           spread_bp=round((d["ask"] - d["bid"]) / d["mid"] * 1e4, 2) if ok and d.get("bid") and d.get("ask") else None,
                           funding_h=d.get("funding_h") if ok else None, oi_usd=d.get("oi_usd") if ok else None,   # stale sample: every value null (audit F11)
                           age_s=None if not d.get("ts") else round(now - d["ts"], 1), stale=not ok)
            flows[v] = [x for t, x in list(self.vflow[v].get(c, ())) if t >= now - 300]   # was "deque mutated during iteration" (3x on 10-21)
        for v, xs in flows.items():
            rows[v].update(vol_5m_usd=round(sum(abs(x) for x in xs), 0) if xs else (0.0 if v != "okx" or self.ctval.get(c) else None),
                           ofi_5m=round(sum(xs) / sum(abs(x) for x in xs), 4) if xs and sum(abs(x) for x in xs) > 0 else None, trades_5m=len(xs))
        mids = sorted(r["mid"] for r in rows.values() if r.get("mid"))
        cons = (mids[len(mids) // 2] if len(mids) % 2 else (mids[len(mids) // 2 - 1] + mids[len(mids) // 2]) / 2) if mids else None
        allx = [x for xs in flows.values() for x in xs]; tot = sum(abs(x) for x in allx)
        vol = {v: r.get("vol_5m_usd") or 0 for v, r in rows.items()}; vt = sum(vol.values())
        others = sorted(r["funding_h"] for v, r in rows.items() if v != "hyperliquid" and r.get("funding_h") is not None)
        fmed = others[len(others) // 2] if others else None
        return dict(rows=rows, n_fresh=len(mids), consensus_mid=cons, hl_vs_consensus_bp=round((hm / cons - 1) * 1e4, 2) if hm and cons and len(mids) >= 3 else None,
                    ofi_5m_all=round(sum(allx) / tot, 4) if tot > 0 else None, flow_venues=sum(1 for xs in flows.values() if xs), vol_5m_all_usd=round(vt, 0), hl_vol_share=round(vol["hyperliquid"] / vt, 4) if vt > 0 else None,
                    hl_funding_h=rows["hyperliquid"]["funding_h"], others_funding_h_median=fmed,
                    funding_gap_h=None if fmed is None or rows["hyperliquid"]["funding_h"] is None else rows["hyperliquid"]["funding_h"] - fmed)

    def snapshot(self, now: float) -> dict:
        self._ensure(); out = {}
        for c in self.coins:
            h, l, s = self.hl.get(c), self.lt.get(c), self.sp.get(c)
            age = lambda d: None if not d else round(now - d["ts"], 1)
            fresh = lambda d: d is not None and now - d["ts"] <= STALE_S
            hm = h["mid"] if fresh(h) else None; lm = l["mid"] if fresh(l) else None; sm = s["mid"] if fresh(s) else None
            o1, f1, n1 = self._ofi(c, now, 60); o5, f5, n5 = self._ofi(c, now, 300)
            px, src = self.price(c, now)
            stale = [k for k, d in (("hyperliquid", h), ("lighter", l), ("spot", s)) + tuple((v, self.px[v].get(c)) for v in EXT) if not (d and d.get("ts") and now - d["ts"] <= STALE_S)]
            vx = self.venues(c, now)
            out[c] = dict(hl_mid=hm, lighter_mid=lm, lighter_bid=l.get("bid") if fresh(l) else None, lighter_ask=l.get("ask") if fresh(l) else None,
                          lighter_spread_bp=round((l["ask"] - l["bid"]) / l["mid"] * 1e4, 2) if fresh(l) and l.get("bid") and l.get("ask") else None,
                          lighter_oi=l.get("oi") if fresh(l) else None, spot_mid=sm,
                          lighter_hl_bp=round((lm / hm - 1) * 1e4, 2) if lm and hm else None,
                          spot_premium_bp=round((hm / sm - 1) * 1e4, 2) if hm and sm else None,
                          ret_1m=self._ret(c, now, 60), ret_5m=self._ret(c, now, 300), ret_15m=self._ret(c, now, 900),
                          ofi_1m=o1, ofi_5m=o5, flow_usd_1m=f1, flow_usd_5m=f5, trades_1m=n1, trades_5m=n5,
                          price=px, price_source=src, age_s=dict(hyperliquid=age(h), lighter=age(l), spot=age(s)), stale=stale,
                          consensus_mid=vx["consensus_mid"], hl_vs_consensus_bp=vx["hl_vs_consensus_bp"], venues_fresh=vx["n_fresh"],
                          ofi_5m_all=vx["ofi_5m_all"], flow_venues=vx["flow_venues"], vol_5m_all_usd=vx["vol_5m_all_usd"], hl_vol_share=vx["hl_vol_share"],
                          hl_funding_h=vx["hl_funding_h"], others_funding_h_median=vx["others_funding_h_median"], funding_gap_h=vx["funding_gap_h"],
                          venues=vx["rows"])
        return out

    def health(self, now: float) -> dict:
        self._ensure()
        return {k: dict(v, age_s=None if v["last"] is None else round(now - v["last"], 1), ok=v["last"] is not None and now - v["last"] <= STALE_S)
                for k, v in self.feeds.items()}
