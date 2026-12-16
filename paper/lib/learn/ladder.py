"""The goal ladder owner set (2026-10-21): 1) win rate, 2) then a rising daily profit, 3) then a rising return rate.
A rung is passed only on measured results, and each rung keeps the one below it (a higher daily profit with a falling win
rate is not progress). Win rate here always means trades that made money AFTER costs, with positive mean PnL: a high win rate
with negative expectancy (small wins, big losses) fails rung 1.

  rung 1  win rate     >= 20 closed trades, Wilson 90% lower bound of the win rate >= 50%, mean PnL per trade > 0
  rung 2  daily profit >= 10 days, >= 60% of days positive, mean day > 0, 14-day trend of daily profit >= 0
  rung 3  return rate  >= 28 days, last 14 days' return > previous 14 days' and > 0, drawdown inside the wallet limit
Next action per rung: 1 -> keep shadow, cut what loses (filters, hold);  2 -> raise size step by step (+25% capital when
rung 2 holds two weeks); 3 -> compound (keep profits in, raise leverage only inside the tier cap). Size and leverage changes
are proposals: config/accounts.json and real money stay with owner.
"""
from __future__ import annotations
import numpy as np

LIVE = False


def wilson_lo(w, n, z=1.64):
    if not n: return None
    p = w / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * np.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def rung1(trades):
    n = len(trades); w = sum(t["win"] for t in trades); mean = sum(t["pnl"] for t in trades) / n if n else None
    lo = wilson_lo(w, n)
    ok = n >= 20 and lo is not None and lo >= 0.5 and (mean or 0) > 0
    return dict(ok=ok, n=n, win=round(w / n, 4) if n else None, wilson=round(lo, 4) if lo is not None else None, mean=mean,
                need="거래 20건 이상" if n < 20 else ("승률 하한 50% 이상" if (lo or 0) < 0.5 else ("거래당 손익 플러스" if (mean or 0) <= 0 else "")))


def rung2(daily):
    """daily: [(day, usd)] oldest first."""
    n = len(daily); xs = [v for _, v in daily]
    pos = sum(v > 0 for v in xs) / n if n else None; mean = sum(xs) / n if n else None
    last = xs[-14:]; slope = float(np.polyfit(range(len(last)), last, 1)[0]) if len(last) >= 3 else None
    ok = n >= 10 and (pos or 0) >= 0.6 and (mean or 0) > 0 and (slope or 0) >= 0
    return dict(ok=ok, days=n, pos_days=round(pos, 3) if pos is not None else None, mean=mean, slope=slope,
                need="기록 10일 이상" if n < 10 else ("플러스인 날 60% 이상" if (pos or 0) < 0.6 else ("하루 평균 플러스" if (mean or 0) <= 0 else ("일 수익 추세 상승" if (slope or 0) < 0 else ""))))


def rung3(daily, capital, max_dd_pct):
    xs = [v for _, v in daily]; n = len(xs)
    if n < 28: return dict(ok=False, days=n, need="기록 28일 이상", r_last=None, r_prev=None, dd=None)
    eq = capital + np.cumsum(xs); pk = np.maximum.accumulate(np.r_[capital, eq])[1:]; dd = float(((pk - eq) / pk).max() * 100)
    r_last = sum(xs[-14:]) / capital * 100; r_prev = sum(xs[-28:-14]) / capital * 100
    ok = r_last > 0 and r_last > r_prev and dd <= (max_dd_pct or 100)
    return dict(ok=ok, days=n, r_last=round(r_last, 3), r_prev=round(r_prev, 3), dd=round(dd, 3),
                need="" if ok else ("최근 14일 수익률이 이전보다 높아야" if r_last <= r_prev or r_last <= 0 else "낙폭 한도 초과"))


ACTION = {0: "그림자 유지 · 지는 구간 거르기(검증된 필터) · 지는 구성원 보류",
          1: "승률 유지하며 크기 단계 상향 제안(2주 유지 시 자본 +25%)",
          2: "복리(수익 재투입) · 등급 한도 안에서만 레버리지 상향 제안",
          3: "3단계 유지 · 다음 등급 지갑으로 확장 검토"}


def evaluate(trades, daily, capital, max_dd_pct):
    r1 = rung1(trades); r2 = rung2(daily); r3 = rung3(daily, capital, max_dd_pct)
    stage = 0
    if r1["ok"]: stage = 1
    if stage == 1 and r2["ok"]: stage = 2
    if stage == 2 and r3["ok"]: stage = 3
    return dict(stage=stage, rung1=r1, rung2=r2, rung3=r3, action=ACTION[stage])
