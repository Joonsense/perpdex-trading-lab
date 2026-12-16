"""Strategy lab hypotheses (owner 2026-10-21: make new strategies in the backtest, apply, reflect, improve, without overdoing it).
RESEARCH / PAPER ONLY. Each family = one market idea, a small grid (fixed before any result) and a refinement grid the
lab may use after reflection. fn(df, coin, **p) -> target position per bar decided at the bar close (no look-ahead), the
same contract as money/backtest/strategies.py. Columns: open high low close volume quote_volume taker_buy_volume oi
hlfund_rate (+ bnfund_h, Binance funding per hour, attached by the lab loader when the family needs it).
"""
from __future__ import annotations
import numpy as np, pandas as pd

LIVE = False


def machine(le, se, lx, sx, max_bars=None):
    n = len(le); pos = np.zeros(n); p = 0; age = 0
    for i in range(n):
        if p != 0:
            age += 1
            if (p > 0 and lx[i]) or (p < 0 and sx[i]) or (max_bars and age >= max_bars): p = 0
        if p == 0:
            if le[i]: p, age = 1, 0
            elif se[i]: p, age = -1, 0
        pos[i] = p
    return pos


def _bpd(df): return max(int(round(86400 / (df.index[1] - df.index[0]).total_seconds())), 1)


def _z(x: pd.Series, w: int, mp: int) -> np.ndarray:
    return ((x - x.rolling(w, min_periods=mp).mean()) / x.rolling(w, min_periods=mp).std()).values


def flow_exhaustion(df, coin, k=3.0, flip=0.0, H=8):
    """1h move beyond k sigma with Binance taker flow over that hour on the same side (forced / panic flow), and the last bar's
    flow turning the other way by > flip: fade the move."""
    bpd = _bpd(df); h = max(bpd // 24, 1)
    r = df.close.pct_change(h); sd = df.close.pct_change().rolling(bpd * 30, min_periods=bpd * 5).std() * np.sqrt(h)
    z = (r / sd).values
    v = df.volume.replace(0, np.nan); o1h = (2 * df.taker_buy_volume.rolling(h).sum() / v.rolling(h).sum() - 1).values
    o = (2 * df.taker_buy_volume / v - 1).values
    le = (z < -k) & (o1h < 0) & (o > flip); se = (z > k) & (o1h > 0) & (o < -flip)
    no = np.zeros(len(z), bool)
    return machine(le, se, no, no, max_bars=H)


def funding_gap_fade(df, coin, z=2.5, H=12):
    """HL funding far above Binance's (7-day z of the gap) = HL longs crowded vs the market: short; far below: long."""
    g = (df.hlfund_rate.ffill() - df.bnfund_h.ffill())
    zz = _z(g, _bpd(df) * 7, _bpd(df) * 3)
    le = zz < -z; se = zz > z; no = np.zeros(len(zz), bool)
    return machine(le, se, no, no, max_bars=H)


def volume_spike_reversal(df, coin, m=4.0, wick=0.66, H=8):
    """Quote volume >= m x its 30-day median, bar range >= 2 x ATR14 and the close back in the far part of the bar
    (a long wick): fade the wick's direction (long after a long lower wick, short after a long upper wick)."""
    bpd = _bpd(df); qv = df.quote_volume
    spike = (qv / qv.rolling(bpd * 30, min_periods=bpd * 5).median()).values >= m
    tr = pd.concat([df.high - df.low, (df.high - df.close.shift()).abs(), (df.low - df.close.shift()).abs()], axis=1).max(axis=1)
    big = ((df.high - df.low) / tr.rolling(14).mean().shift()).values >= 2
    pos_in = ((df.close - df.low) / (df.high - df.low).replace(0, np.nan)).values
    le = spike & big & (pos_in >= wick); se = spike & big & (pos_in <= 1 - wick); no = np.zeros(len(le), bool)
    return machine(le, se, no, no, max_bars=H)


def oi_flush_bounce(df, coin, d=0.03, k=1.5, H=8):
    """Hourly bars: OI down more than d over 4 h while price moved more than k sigma (positions forced out): fade the move."""
    bpd = _bpd(df)
    r = df.close.pct_change(4); sd = df.close.pct_change().rolling(bpd * 30, min_periods=bpd * 5).std() * 2
    z = (r / sd).values; doi = df.oi.pct_change(4).values
    le = (z < -k) & (doi < -d); se = (z > k) & (doi < -d); no = np.zeros(len(z), bool)
    return machine(le, se, no, no, max_bars=H)


def funding_extreme_revert(df, coin, z=2.5, H=24):
    """HL funding 30-day z-score beyond z: the paying side is crowded, trade against it; out when funding is back to normal
    (|z| < 0.5) or after H bars."""
    zz = _z(df.hlfund_rate.ffill(), _bpd(df) * 30, _bpd(df) * 7)
    le = zz < -z; se = zz > z; lx = zz > -0.5; sx = zz < 0.5
    return machine(le, se, lx, sx, max_bars=H)


def compression_breakout(df, coin, pct=0.15, H=12):
    """Hourly bars: 24 h realised range in the bottom pct of its 60-day history, then a close beyond the 24 h high / low:
    follow the break."""
    bpd = _bpd(df); w = bpd
    rng = (df.high.rolling(w).max() - df.low.rolling(w).min()) / df.close
    rk = rng.rolling(bpd * 60, min_periods=bpd * 10).rank(pct=True).shift().values
    hi = df.high.rolling(w).max().shift().values; lo = df.low.rolling(w).min().shift().values; c = df.close.values
    le = (rk <= pct) & (c > hi); se = (rk <= pct) & (c < lo); no = np.zeros(len(c), bool)
    return machine(le, se, no, no, max_bars=H)


# ---------------- liquidation-cascade fade variants (owner 2026-10-21) ----------------
def _fade_core(df, k, oi_drop):
    """money/backtest/strategies.liq_fade's trigger: 1 h move beyond k sigma while OI fell more than oi_drop over that hour."""
    bpd = _bpd(df); h = max(bpd // 24, 1)
    r = df.close.pct_change(h); sd = df.close.pct_change().rolling(bpd * 30, min_periods=min(500, bpd * 5)).std() * np.sqrt(h)
    z = (r / sd).values; doi = df.oi.pct_change(h).values
    return (z < -k) & (doi < -oi_drop), (z > k) & (doi < -oi_drop)


def fade_1h(df, coin, k=3.0, oi_drop=0.02, H=2):
    """The fade on hourly bars (move over 1 bar, OI drop over 1 bar), out after H hours."""
    r = df.close.pct_change(); sd = df.close.pct_change().rolling(24 * 30, min_periods=24 * 5).std()
    z = (r / sd).values; doi = df.oi.pct_change().values
    le = (z < -k) & (doi < -oi_drop); se = (z > k) & (doi < -oi_drop); no = np.zeros(len(z), bool)
    return machine(le, se, no, no, max_bars=H)


def fade_fund_neg(df, coin, k=4.0, oi_drop=0.02, H=4):
    """The fade only while HL funding is negative (shorts pay: a crowded short side being squeezed out of a drop / a weak
    long side flushed in a pump). The funding condition is the in-sample candidate found 2026-10-21."""
    le, se = _fade_core(df, k, oi_drop); neg = (df.hlfund_rate.ffill() < 0).values
    no = np.zeros(len(le), bool)
    return machine(le & neg, se & neg, no, no, max_bars=H)


def fade_crash_day(df, coin, k=5.4, btc=0.028, H=4):
    """Long after a deep 1h dump (z below -k, no OI condition) while BTC fell more than btc over the same hour: the market-wide
    crash day. lab.discrim (2026-11-02, rule and edges fixed on 2023-10..2024-09 before the other years were read): this cell
    made +56 / +211 / +162 / +128 / +275 bp a trade in the five years 2021-10..2026-09, the rest of the fade -5 / -7 / +11 /
    +32 / +10. lab.oi_units: the fade's USD OI drop only filtered shorts, which lose; so long only, no OI."""
    le, _ = _fade_core(df, k, -1e9)
    b = _base_close(_tf_of(df))["BTC"].reindex(df.index); h = max(_bpd(df) // 24, 1)
    no = np.zeros(len(df), bool)
    return machine(le & (b.pct_change(h) < -btc).values, no, no, no, max_bars=H)


def fade_flow_confirm(df, coin, k=4.0, oi_drop=0.02, H=4, flip=0.0):
    """The fade only when the signal bar's Binance taker flow already turned against the move (buyers back after a drop)."""
    le, se = _fade_core(df, k, oi_drop)
    o = (2 * df.taker_buy_volume / df.volume.replace(0, np.nan) - 1).values
    no = np.zeros(len(le), bool)
    return machine(le & (o > flip), se & (o < -flip), no, no, max_bars=H)


def fade_big(df, coin, k=5.0, oi_drop=0.03, H=4):
    """Only the big cascades: a stronger move and a deeper OI drop than the base fade (k 4, OI 2 %)."""
    le, se = _fade_core(df, k, oi_drop); no = np.zeros(len(le), bool)
    return machine(le, se, no, no, max_bars=H)


# ---------------- market context families (2026-10-22): BTC lead, basket-relative move, OI build ----------------
_BASE = {}
CONTEXT: dict = {}   # tf -> DataFrame of base-coin closes for the dataset under test (set by lab.engine for the HL holdout frames)
CONTEXT_OI: dict = {}   # tf -> DataFrame of base-coin open interest for the dataset under test (same rule as CONTEXT)
_BASE_OI = {}


def _base_close(tf: str) -> pd.DataFrame:
    """Closes of the 6 base coins the family compares a coin with: the dataset's own (CONTEXT, set by the lab engine while it
    tests the Oct HL holdout frames), else the 1-year backtest data (money/backtest lib, 2025-10 -> 2026-09), cached."""
    if tf in CONTEXT: return CONTEXT[tf]
    if tf not in _BASE:
        import sys, os
        sys.path.insert(0, os.path.join(os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))), "money", "backtest"))
        import lib as BL
        _BASE[tf] = pd.DataFrame({c: BL.load(c, tf).close for c in BL.COINS})
    return _BASE[tf]


def _base_oi(tf: str) -> pd.DataFrame:
    """Open interest of the 6 base coins for the dataset under test (CONTEXT_OI), else the 1-year backtest data, cached."""
    if tf in CONTEXT_OI: return CONTEXT_OI[tf]
    if tf not in _BASE_OI:
        import sys, os
        sys.path.insert(0, os.path.join(os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))), "money", "backtest"))
        import lib as BL
        _BASE_OI[tf] = pd.DataFrame({c: BL.load(c, tf).oi for c in BL.COINS})
    return _BASE_OI[tf]


def _tf_of(df) -> str:
    m = int(round((df.index[1] - df.index[0]).total_seconds() / 60))
    return {5: "5m", 15: "15m", 60: "1h", 240: "4h"}[m]


def _lead_lag(df, coin, leader, k, lag, H):
    """The leader moves beyond k sigma in one bar while this coin moved less than lag x as much (own sigma) the same way:
    enter in the leader's direction, out after H bars. The leader (and BTC, the market's own leader) never trade."""
    if coin in (leader, "BTC"): return np.zeros(len(df))
    tf = _tf_of(df); b = _base_close(tf)[leader].reindex(df.index)
    bpd = _bpd(df); w, mp = bpd * 30, bpd * 5
    rb = b.pct_change(); rc = df.close.pct_change()
    zb = (rb / rb.rolling(w, min_periods=mp).std()).values; zc = (rc / rc.rolling(w, min_periods=mp).std()).values
    le = (zb > k) & (zc < lag * zb); se = (zb < -k) & (zc > lag * zb); no = np.zeros(len(df), bool)
    return machine(le, se, no, no, max_bars=H)


def eth_lead_lag(df, coin, k=3.0, lag=0.33, H=4):
    """Is lead-lag a market mechanism or a BTC quirk? The same rule with ETH as the leader, on the alts (not BTC, not ETH)."""
    return _lead_lag(df, coin, "ETH", k, lag, H)


def btc_lead_lag_5m(df, coin, k=3.5, lag=0.33, H=6):
    """The BTC lead-lag on 5-minute bars: if the catch-up is real it should also show at a finer grain."""
    return _lead_lag(df, coin, "BTC", k, lag, H)


def btc_cascade_alt_fade(df, coin, k=3.0, oi_drop=0.02, H=4):
    """BTC liquidation cascade (1 h move beyond k sigma while BTC OI fell more than oi_drop: the money/backtest liq_fade
    trigger, on BTC) -> trade the alts against BTC's move: they were dragged by forced flow, not by their own news."""
    if coin == "BTC": return np.zeros(len(df))
    tf = _tf_of(df); bc = _base_close(tf)["BTC"].reindex(df.index); bo = _base_oi(tf)["BTC"].reindex(df.index)
    bpd = _bpd(df); h = max(bpd // 24, 1)
    r = bc.pct_change(h); sd = bc.pct_change().rolling(bpd * 30, min_periods=min(500, bpd * 5)).std() * np.sqrt(h)
    z = (r / sd).values; doi = bo.pct_change(h).values
    le = (z < -k) & (doi < -oi_drop); se = (z > k) & (doi < -oi_drop); no = np.zeros(len(df), bool)
    return machine(le, se, no, no, max_bars=H)


def btc_lead_lag(df, coin, k=3.0, lag=0.33, H=4):
    """BTC moves beyond k sigma in one bar while this coin has moved less than lag x as much (in its own sigma) the same way:
    the coin catches up. Enter in BTC's direction, out after H bars. BTC itself never trades."""
    if coin == "BTC": return np.zeros(len(df))
    b = _base_close("15m")["BTC"].reindex(df.index)
    bpd = _bpd(df); w, mp = bpd * 30, bpd * 5
    rb = b.pct_change(); rc = df.close.pct_change()
    zb = (rb / rb.rolling(w, min_periods=mp).std()).values; zc = (rc / rc.rolling(w, min_periods=mp).std()).values
    le = (zb > k) & (zc < lag * zb); se = (zb < -k) & (zc > lag * zb); no = np.zeros(len(df), bool)
    return machine(le, se, no, no, max_bars=H)


def _market_z(df, coin) -> np.ndarray:
    """The market's own move over the fade's 1 h window, in sigma: the median over the other base coins of each one's
    1 h move / its 30-day sigma (the same z the fade trigger uses), aligned to this coin's bars."""
    tf = _tf_of(df); b = _base_close(tf).reindex(df.index)
    bpd = _bpd(df); h = max(bpd // 24, 1); zs = []
    for c in b.columns:
        if c == coin: continue
        r = b[c].pct_change(h); sd = b[c].pct_change().rolling(bpd * 30, min_periods=min(500, bpd * 5)).std() * np.sqrt(h)
        zs.append(r / sd)
    return pd.concat(zs, axis=1).median(axis=1).values


def fade_idio(df, coin, k=4.0, oi_drop=0.02, m=2.0, H=4):
    """The fade only when the cascade is mostly this coin's own: the rest of the market moved less than m sigma the same way
    in that hour (forced flow without market news should revert harder). Most cascades are market-wide: on the in-sample
    trigger bars the market's same-way move has a median of 4.5 sigma (distribution only, no returns looked at), so m 2 / 3."""
    le, se = _fade_core(df, k, oi_drop); mz = _market_z(df, coin); no = np.zeros(len(le), bool)
    return machine(le & (mz > -m), se & (mz < m), no, no, max_bars=H)


def fade_market(df, coin, k=4.0, oi_drop=0.02, m=2.0, H=4):
    """The fade only when the whole market cascaded with it: the other coins also moved beyond m sigma the same way (the
    counterpart of fade_idio: together they show where the base fade's edge sits)."""
    le, se = _fade_core(df, k, oi_drop); mz = _market_z(df, coin); no = np.zeros(len(le), bool)
    return machine(le & (mz <= -m), se & (mz >= m), no, no, max_bars=H)


def basket_relative_revert(df, coin, m=2.5, look=24, H=12):
    """The coin's move over `look` bars against the 6-coin basket median (same bars), as a z-score of that relative move's
    30-day history: beyond m, trade the relative move back (one leg, so market beta stays in the result)."""
    base = _base_close("1h").reindex(df.index)
    rel = df.close.pct_change(look) - base.pct_change(look).median(axis=1)
    z = _z(rel, _bpd(df) * 30, _bpd(df) * 7)
    le = z < -m; se = z > m; lx = z > -0.5; sx = z < 0.5
    return machine(le, se, lx, sx, max_bars=H)


def oi_build_breakout(df, coin, d=0.08, pct=0.25, H=12):
    """Hourly bars: open interest up more than d over 24 h while the 24 h range sits in the bottom pct of its 60-day history
    (new positions pile into a quiet market), then a close beyond the 24 h high / low: follow the break (crowd forced out)."""
    bpd = _bpd(df); w = bpd
    rng = (df.high.rolling(w).max() - df.low.rolling(w).min()) / df.close
    rk = rng.rolling(bpd * 60, min_periods=bpd * 10).rank(pct=True).shift().values
    doi = df.oi.pct_change(w).shift().values
    hi = df.high.rolling(w).max().shift().values; lo = df.low.rolling(w).min().shift().values; c = df.close.values
    ok = (rk <= pct) & (doi > d)
    le = ok & (c > hi); se = ok & (c < lo); no = np.zeros(len(c), bool)
    return machine(le, se, no, no, max_bars=H)


def funding_settle_drift(df, coin, z=2.0, lead=1, H=2):
    """Binance funding settles at 00 / 08 / 16 UTC. Hourly bars: at the close of the bar `lead` hours before a settlement,
    if Binance funding (per hour, 30-day z) is far positive the paying longs trim before paying: short; far negative: long.
    Out after H bars (through the settlement). Idea queue 2026-10-22 '펀딩 정산 시각 전후 움직임'."""
    hrs = df.index.hour.values; close_h = (hrs + 1) % 24                 # an hourly bar opening at h closes at h + 1
    at = np.isin((close_h + lead) % 24, (0, 8, 16))
    zz = _z(pd.Series(df.bnfund_h.values, index=df.index).ffill(), _bpd(df) * 30, _bpd(df) * 7)
    le = at & (zz < -z); se = at & (zz > z); no = np.zeros(len(df), bool)
    return machine(le, se, no, no, max_bars=H)


def weekend_gap_fade(df, coin, k=2.0, H=6):
    """CME 비트코인 선물은 금요일 16:00 ~ 일요일 17:00 (시카고) 쉰다. 그동안 얇은 호가에서 난 크립토 주말 움직임
    (금 16:00 종가 -> 일 17:00 종가)이 최근 30일 1시간 수익률 표준편차 x sqrt(주말 시간) 의 k 배를 넘으면, CME 가 열리는
    봉에서 반대로 들어가 H 봉 보유 (CME 갭 메우기). 시카고 시간이라 DST 는 tz_convert 가 처리.
    owner 2026-11-01 '신규 전략 주기적으로 파악'."""
    loc = (df.index + (df.index[1] - df.index[0])).tz_convert("America/Chicago")     # bar close, Chicago
    wd, hr = loc.dayofweek.values, loc.hour.values; mn = loc.minute.values
    fri = (wd == 4) & (hr == 16) & (mn == 0); sun = (wd == 6) & (hr == 17) & (mn == 0)
    c = df.close.values
    ref = pd.Series(np.where(fri, c, np.nan), index=df.index).ffill().values
    step_h = (df.index[1] - df.index[0]).total_seconds() / 3600
    sd = df.close.pct_change().rolling(int(24 * 30 / step_h), min_periods=int(24 * 7 / step_h)).std().values * np.sqrt(49 / step_h)
    z = (c / ref - 1) / sd
    le = sun & (z < -k); se = sun & (z > k); no = np.zeros(len(df), bool)
    return machine(le, se, no, no, max_bars=H)


# ---------------- stop overlay (2026-10-22, owner "연구실 엔진에 손절 구조"): any family + an ATR stop ----------------
def _atr_frac(df) -> np.ndarray:
    """ATR14 / close, known at each bar's close."""
    h, l, c = df.high.values, df.low.values, df.close.values; pc = np.r_[c[0], c[:-1]]
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    return pd.Series(tr).rolling(14).mean().values / c


def stop_overlay(df, pos, sl: float):
    """Kept for the stop-only callers and tests; exit_overlay(df, pos, sl, None) does the same."""
    return exit_overlay(df, pos, sl, None)


def _stop_overlay_legacy(df, pos, sl: float):
    """A stop at sl x ATR14 from the entry close on top of the family's own positions. Paper accounting, conservative (the
    learn.exits rule): the stop is checked on each held bar's low / high and fills at the stop price, or at the worse open
    when the bar gaps through it. The stopped bar ends the trade (the rest of that same-side run is flat; an opposite
    signal on that bar still enters at its close). Returns (pos, ret, fill): ret = df.ret with the stopped bars' return
    replaced by fill / previous close - 1 (bar returns only ever apply to the position held over that bar), fill = the
    stop fill price on stopped bars, NaN elsewhere."""
    p = np.nan_to_num(np.asarray(pos, dtype=float)).copy()
    o, h, l, c = (df[k].values for k in ("open", "high", "low", "close"))
    ret = (df["ret"].values if "ret" in df else df.close.pct_change().fillna(0.0).values).astype(float).copy()
    atr = _atr_frac(df); fill = np.full(len(p), np.nan); side, stop = 0, np.nan
    for i in range(len(p)):
        if side != 0 and i > 0 and np.isfinite(stop):
            if (l[i] <= stop) if side > 0 else (h[i] >= stop):
                f = min(stop, o[i]) if side > 0 else max(stop, o[i])
                fill[i] = f; ret[i] = f / c[i - 1] - 1
                j = i
                while j < len(p) and np.sign(p[j]) == side: p[j] = 0.0; j += 1
                side = 0
        if p[i] == 0: side, stop = 0, np.nan
        elif i == 0 or p[i] != p[i - 1]:
            side = int(np.sign(p[i])); stop = c[i] * (1 - side * sl * atr[i]) if np.isfinite(atr[i]) else np.nan
    return p, ret, fill


def exit_overlay(df, pos, sl: float | None, tp: float | None):
    """stop_overlay plus a take profit at tp x ATR14 from the entry close (owner 2026-10-22 "단타로 빠르게 이익을 내고 나오는 것"):
    checked on each held bar's high / low, filled at the take-profit price, never better; a bar that touches both the stop
    and the take profit counts as the stop (conservative, the learn.exits rule). Returns (pos, ret, fill) like stop_overlay."""
    p = np.nan_to_num(np.asarray(pos, dtype=float)).copy()
    o, h, l, c = (df[k].values for k in ("open", "high", "low", "close"))
    ret = (df["ret"].values if "ret" in df else df.close.pct_change().fillna(0.0).values).astype(float).copy()
    atr = _atr_frac(df); fill = np.full(len(p), np.nan); side, stop, take = 0, np.nan, np.nan
    for i in range(len(p)):
        if side != 0 and i > 0:
            hit_sl = np.isfinite(stop) and ((l[i] <= stop) if side > 0 else (h[i] >= stop))
            hit_tp = np.isfinite(take) and ((h[i] >= take) if side > 0 else (l[i] <= take))
            if hit_sl or hit_tp:
                if hit_sl: f = min(stop, o[i]) if side > 0 else max(stop, o[i])
                else: f = take
                fill[i] = f; ret[i] = f / c[i - 1] - 1
                j = i
                while j < len(p) and np.sign(p[j]) == side: p[j] = 0.0; j += 1
                side = 0
        if p[i] == 0: side, stop, take = 0, np.nan, np.nan
        elif i == 0 or p[i] != p[i - 1]:
            side = int(np.sign(p[i])); a = atr[i] if np.isfinite(atr[i]) else np.nan
            stop = c[i] * (1 - side * sl * a) if sl is not None and np.isfinite(a) else np.nan
            take = c[i] * (1 + side * tp * a) if tp is not None and np.isfinite(a) else np.nan
    return p, ret, fill


def positions(fn, df, coin, params: dict):
    """The family's positions for params; params may carry sl (an ATR stop multiple) and tp (an ATR take-profit multiple),
    applied by exit_overlay. Returns (pos, df, fill): df with ret replaced on the exit bars, fill = the exit fill prices
    (NaN where the family's own exit applied)."""
    p = dict(params or {}); sl = p.pop("sl", None); tp = p.pop("tp", None)
    pos = fn(df, coin, **p)
    if isinstance(pos, tuple): pos = pos[0]
    if sl is None and tp is None: return np.asarray(pos, dtype=float), df, np.full(len(df), np.nan)
    pos, ret, fill = exit_overlay(df, pos, None if sl is None else float(sl), None if tp is None else float(tp))
    return pos, df.assign(ret=ret), fill


# key -> (fn, tf, grid, refine grid, needs, hypothesis in Korean)
FAMILIES = {
    "flow_exhaustion": (flow_exhaustion, "15m", [dict(k=k, flip=f, H=H) for k in (2.5, 3.5) for f in (0.0, 0.1) for H in (4, 8)],
                        [dict(k=k, flip=f, H=H) for k in (2.0, 3.0, 4.0) for f in (0.05, 0.2) for H in (2, 4, 12)],
                        ("taker_buy_volume",), "1시간 급변 + 같은 방향 체결 쏠림 뒤 마지막 봉 체결이 반대로 돌면 되돌림"),
    "funding_gap_fade": (funding_gap_fade, "1h", [dict(z=z, H=H) for z in (2.0, 3.0) for H in (4, 12)],
                         [dict(z=z, H=H) for z in (1.5, 2.5, 3.5) for H in (8, 24)], ("bnfund_h",), "HL 펀딩이 바이낸스보다 극단적으로 높으면 HL 롱 과밀: 반대로"),
    "volume_spike_reversal": (volume_spike_reversal, "15m", [dict(m=m, wick=w, H=H) for m in (3.0, 5.0) for w in (0.66,) for H in (4, 8)],
                              [dict(m=m, wick=w, H=H) for m in (4.0, 6.0) for w in (0.6, 0.75) for H in (2, 4, 8)], (), "거래량 폭발 + 긴 꼬리: 꼬리 반대 방향"),
    "oi_flush_bounce": (oi_flush_bounce, "1h", [dict(d=d, k=k, H=H) for d in (0.02, 0.04) for k in (1.5,) for H in (4, 8)],
                        [dict(d=d, k=k, H=H) for d in (0.015, 0.03, 0.05) for k in (1.0, 2.0) for H in (2, 6)], ("oi",), "1시간봉 OI 급감 + 가격 급변 = 강제 청산: 되돌림"),
    "funding_extreme_revert": (funding_extreme_revert, "1h", [dict(z=z, H=H) for z in (2.0, 3.0) for H in (8, 24)],
                               [dict(z=z, H=H) for z in (1.5, 2.5) for H in (12, 48)], (), "HL 펀딩 극단 = 지불하는 쪽 과밀: 반대로, 정상화되면 청산"),
    "fade_1h": (fade_1h, "1h", [dict(k=k, oi_drop=o, H=H) for k in (2.5, 3.5) for o in (0.01, 0.02) for H in (1, 3)],
                [dict(k=k, oi_drop=o, H=H) for k in (2.0, 3.0, 4.0) for o in (0.015, 0.03) for H in (2, 4)], ("oi",), "청산 페이드 1시간봉 버전: 1시간 급변 + OI 급감이면 되돌림"),
    "fade_fund_neg": (fade_fund_neg, "15m", [dict(k=k, oi_drop=o, H=H) for k in (3.0, 4.0) for o in (0.01, 0.02) for H in (4, 8)],
                      [dict(k=k, oi_drop=o, H=H) for k in (2.5, 3.5) for o in (0.015,) for H in (2, 4, 6)], ("oi",), "청산 페이드를 HL 펀딩이 음수일 때만 (기록부에서 찾은 후보를 독립 가설로)"),
    "fade_crash_day": (fade_crash_day, "15m", [dict(k=5.4, btc=0.028, H=4)], [dict(k=k, btc=x, H=4) for k in (5.0, 6.0) for x in (0.02, 0.035)], (),
                       "시장 폭락 날만: 1시간 깊은 급락(z<-5.4) 에 BTC 도 1시간 2.8% 넘게 빠졌을 때 롱 (OI 조건 없음, 5년 모두 플러스)"),
    "fade_crash_day_b2": (fade_crash_day, "15m", [dict(k=5.4, btc=0.02, H=4)], [], (),
                          "시장 폭락 날 BTC 2% 변형: z<-5.4 급락 + BTC 1시간 2.0% 넘게 하락 (owner 2026-11-02 '최대한 이익', 같은 5년 이웃 비교에서 골라 별도 관찰)"),
    "fade_flow_confirm": (fade_flow_confirm, "15m", [dict(k=k, oi_drop=o, H=4, flip=f) for k in (3.0, 4.0) for o in (0.01, 0.02) for f in (0.0, 0.1)],
                          [dict(k=k, oi_drop=0.015, H=H, flip=f) for k in (3.5,) for H in (2, 6) for f in (0.05, 0.2)], ("oi", "taker_buy_volume"), "청산 페이드 + 신호 봉의 바이낸스 체결이 이미 반대로 돌아섰을 때만"),
    "fade_big": (fade_big, "15m", [dict(k=k, oi_drop=o, H=H) for k in (5.0, 6.0) for o in (0.03, 0.04) for H in (4, 8)],
                 [dict(k=k, oi_drop=o, H=H) for k in (4.5, 5.5) for o in (0.025, 0.035) for H in (2, 6)], ("oi",), "큰 캐스케이드만: 더 큰 급변과 더 깊은 OI 하락일 때만 되돌림"),
    "compression_breakout": (compression_breakout, "1h", [dict(pct=p, H=H) for p in (0.1, 0.2) for H in (8, 16)],
                             [dict(pct=p, H=H) for p in (0.05, 0.15) for H in (4, 12, 24)], (), "변동성 압축 뒤 24시간 고점·저점 돌파: 추세 추종"),
    # 2026-10-22: 청산 페이드 변형이 아닌 결이 다른 가설 3개 (시장 맥락)
    "btc_lead_lag": (btc_lead_lag, "15m", [dict(k=k, lag=l, H=H) for k in (2.5, 3.5) for l in (0.33,) for H in (2, 4)],
                     [dict(k=k, lag=l, H=H) for k in (2.0, 3.0) for l in (0.2, 0.5) for H in (1, 3)], (), "BTC 가 한 봉에 크게 움직였는데 이 코인이 덜 따라갔으면 따라잡는다 (선행·지연)"),
    "basket_relative_revert": (basket_relative_revert, "1h", [dict(m=m, look=24, H=H) for m in (2.0, 3.0) for H in (12, 24)],
                               [dict(m=m, look=lk, H=12) for m in (2.5, 3.5) for lk in (8, 48)], (), "6코인 바스켓 중앙값보다 혼자 크게 오르거나 내린 코인은 상대적으로 되돌아온다"),
    "oi_build_breakout": (oi_build_breakout, "1h", [dict(d=d, pct=p, H=12) for d in (0.05, 0.10) for p in (0.2, 0.3)],
                          [dict(d=d, pct=0.25, H=H) for d in (0.07, 0.15) for H in (6, 24)], ("oi",), "조용한 시장에 OI 가 쌓인 뒤 돌파하면 쌓인 쪽이 밀려나며 추세"),
    # 2026-10-22: 선행·지연이 시장 구조인지 확인 (ETH 가 이끌 때, 5분봉) + BTC 강제 청산이 알트를 끌고 갈 때
    "eth_lead_lag": (eth_lead_lag, "15m", [dict(k=k, lag=0.33, H=H) for k in (2.5, 3.5) for H in (2, 4)],
                     [dict(k=k, lag=l, H=H) for k in (3.0,) for l in (0.2, 0.5) for H in (1, 3)], (), "ETH 가 한 봉에 크게 움직였는데 알트가 덜 따라갔으면 따라잡는다 (BTC 선행·지연이 BTC 만의 일인지 확인)"),
    "btc_lead_lag_5m": (btc_lead_lag_5m, "5m", [dict(k=k, lag=0.33, H=H) for k in (3.0, 4.0) for H in (3, 6)],
                        [dict(k=k, lag=l, H=H) for k in (3.5,) for l in (0.2, 0.5) for H in (2, 9)], (), "BTC 선행·지연을 5분봉에서: 진짜 지연이면 더 짧은 단위에서도 보인다"),
    "btc_cascade_alt_fade": (btc_cascade_alt_fade, "15m", [dict(k=k, oi_drop=o, H=4) for k in (3.0, 4.0) for o in (0.01, 0.02)],
                             [dict(k=k, oi_drop=0.015, H=H) for k in (3.5,) for H in (2, 8)], (), "BTC 강제 청산 캐스케이드에 끌려간 알트를 되돌림 방향으로 (알트 자기 OI 와 무관)"),
    # 2026-10-22: 청산 페이드의 엣지가 그 코인만의 청산에서 나오는지, 시장 전체 청산에서 나오는지 (둘이 짝)
    "fade_idio": (fade_idio, "15m", [dict(k=k, oi_drop=o, m=m, H=4) for k in (3.0, 4.0) for o in (0.02,) for m in (2.0, 3.0)],
                  [dict(k=k, oi_drop=0.015, m=m, H=H) for k in (3.5,) for m in (1.5, 2.5) for H in (2, 6)], ("oi",), "청산 페이드를 그 코인만 무너졌을 때만 (나머지 시장은 같은 방향 1시간 m 표준편차 미만; 앞 구간 신호 봉에서 시장 움직임 중앙값이 4.5 표준편차라 m 은 2·3): 시장 뉴스 없는 강제 청산이 더 잘 되돌아온다"),
    "fade_market": (fade_market, "15m", [dict(k=k, oi_drop=o, m=m, H=4) for k in (3.0, 4.0) for o in (0.02,) for m in (2.0, 3.0)],
                    [dict(k=k, oi_drop=0.015, m=m, H=H) for k in (3.5,) for m in (2.5, 4.0) for H in (2, 6)], ("oi",), "청산 페이드를 시장 전체가 같이 무너졌을 때만: fade_idio 의 짝, 둘을 같이 보면 엣지가 어디서 나오는지 보인다"),
    # 2026-10-22 owner "단타로 빠르게 이익을 내고 나오는 것도 고려": 같은 신호에 작은 익절 + 짧은 보유 (exit_overlay tp)
    "fade_quick": (fade_big, "15m", [dict(k=4.0, oi_drop=0.02, H=H, tp=tp, sl=sl) for H in (2, 4) for tp in (0.5, 1.0) for sl in (1.5, 2.5)],
                   [dict(k=k, oi_drop=0.02, H=4, tp=tp, sl=2.0) for k in (3.0, 3.5) for tp in (0.35, 0.75, 1.5)], ("oi",), "청산 페이드의 첫 되돌림만 먹고 나온다: 같은 신호에 ATR 0.5~1배 익절과 2~4봉 보유, 손절 1.5~2.5 ATR"),
    "btc_lead_lag_5m_quick": (btc_lead_lag_5m, "5m", [dict(k=3.0, lag=0.33, H=H, tp=tp, sl=sl) for H in (3, 6) for tp in (0.5, 1.0) for sl in (1.5, 2.5)],
                              [dict(k=k, lag=0.33, H=3, tp=tp, sl=2.0) for k in (3.5, 4.0) for tp in (0.35, 0.75, 1.5)], (), "BTC 선행·지연 5분봉을 작은 익절로 빨리 나온다: 따라잡기의 첫 구간만"),
    "cascade_bounce_5m": (fade_big, "5m", [dict(k=k, oi_drop=0.02, H=H, tp=0.5, sl=sl) for k in (4.0, 5.0) for H in (3, 6) for sl in (1.5, 2.5)],
                          [dict(k=4.5, oi_drop=o, H=6, tp=tp, sl=2.0) for o in (0.015, 0.03) for tp in (0.35, 0.75, 1.0)], ("oi",), "5분봉에서 1시간 급변 + OI 급감 직후 첫 튕김을 0.5 ATR 익절로: 15분봉보다 빨리 들어가 빨리 나온다"),
    # 2026-10-22: 손실이 이익보다 커서 떨어진 가설 4개를 ATR 손절을 얹어 다시 (같은 함수, sl = 손절 ATR 배수; 고정 보유는 손절이 있으니 더 길게도)
    "fade_market_sl": (fade_market, "15m", [dict(k=k, oi_drop=0.02, m=3.0, H=H, sl=sl) for k in (3.0, 4.0) for H in (4, 8) for sl in (1.5, 2.5)],
                       [dict(k=4.0, oi_drop=0.02, m=3.0, H=H, sl=sl) for H in (6, 12) for sl in (1.0, 2.0, 3.0)], ("oi",), "재검토: 시장 전체 청산 페이드 + ATR 손절 (손실이 이익보다 커서 탈락한 가설)"),
    "btc_cascade_alt_fade_sl": (btc_cascade_alt_fade, "15m", [dict(k=k, oi_drop=0.02, H=H, sl=sl) for k in (3.0, 4.0) for H in (4, 8) for sl in (1.5, 2.5)],
                                [dict(k=3.5, oi_drop=0.015, H=H, sl=sl) for H in (6, 12) for sl in (1.0, 2.0, 3.0)], (), "재검토: BTC 캐스케이드 → 알트 되돌림 + ATR 손절 (손실이 이익보다 커서 탈락한 가설)"),
    "oi_flush_bounce_sl": (oi_flush_bounce, "1h", [dict(d=d, k=1.5, H=H, sl=sl) for d in (0.02, 0.04) for H in (4, 8) for sl in (1.5, 2.5)],
                           [dict(d=0.03, k=k, H=H, sl=sl) for k in (1.0, 2.0) for H in (6,) for sl in (1.0, 2.0, 3.0)], ("oi",), "재검토: 1시간 OI 급감 되돌림 + ATR 손절 (자주 이기지만 크게 져서 탈락한 가설)"),
    "fade_1h_sl": (fade_1h, "1h", [dict(k=k, oi_drop=0.02, H=H, sl=sl) for k in (2.5, 3.5) for H in (3, 6) for sl in (1.5, 2.5)],
                   [dict(k=3.0, oi_drop=0.015, H=H, sl=sl) for H in (4, 8) for sl in (1.0, 2.0, 3.0)], ("oi",), "재검토: 청산 페이드 1시간봉 + ATR 손절 (자주 이기지만 크게 져서 탈락한 가설)"),
    "funding_settle_drift": (funding_settle_drift, "1h", [dict(z=z, lead=l, H=2) for z in (1.5, 2.5) for l in (1, 2)],
                             [dict(z=z, lead=1, H=H) for z in (2.0, 3.0) for H in (1, 3)], ("bnfund_h",), "바이낸스 펀딩 정산(0·8·16시 UTC) 직전 과밀한 쪽이 줄이며 가격이 반대로 밀림"),
    "weekend_gap_fade": (weekend_gap_fade, "1h", [dict(k=k, H=H) for k in (1.0, 2.0) for H in (6, 24)],
                         [dict(k=k, H=H) for k in (0.5, 1.5) for H in (12, 48)], (), "CME 가 쉬는 주말에 크게 움직인 만큼 CME 가 열리면 되돌아온다 (갭 메우기)"),
}
