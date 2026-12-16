"""Edge decay watch (owner 2026-10-21, win rate first). OBSERVATION / PAPER: decides only whether the paper judge keeps a
strategy usable; never an order.

Forward results of a strategy = trades it was never fitted on, under the exit plans use:
  holdout   lib/learn/holdx.py (2026-10-01 ->): the adopted version's count, win rate and mean
  ledger    lib/learn/ledger.py: live signals of the strategy settled with its validated exit rule (rule_out)
  When the holdout failed the exit rule (holdx status "fail") the plans keep the original exit (exits.py, entry.py), so
  both parts read the original version instead: holdout "original" and the ledger's orig_out (2026-10-31: the fade was
  paused on the rejected rule's 57 % over 28 while the exit in use read 68 % over 41)
Expected win rate = the adopted version's out-of-sample win rate (entry filter after, else exit rule, else original).
Test: one-sided binomial P(wins <= observed | n, expected).
  insufficient  n < MIN_N
  pause         p < P_PAUSE, or the forward mean is <= 0 with average loss > average win: scoring marks it paused
  watch         p < P_WATCH: shown, nothing changes
  ok            otherwise
"""
from __future__ import annotations
import math

LIVE = False
MIN_N, P_PAUSE, P_WATCH = 15, 0.05, 0.20


def binom_cdf(k: int, n: int, p: float) -> float:
    return sum(math.comb(n, i) * p ** i * (1 - p) ** (n - i) for i in range(0, k + 1))


def forward(k: str, holdx: dict, ledger_rows: dict) -> dict:
    h = (holdx or {}).get(k) or {}; orig = h.get("status") == "fail"
    v = h.get("original") if orig else h.get("filtered") if h.get("has_filter") else h.get("exit") if h.get("has_exit") else None
    n = (v or {}).get("n") or 0; wins = round(n * ((v or {}).get("win") or 0)); s = n * ((v or {}).get("mean_bp") or 0)
    lw = ll = 0.0; nw = nl = 0
    for r in (ledger_rows or {}).values():
        o = r.get("orig_out") if orig else r.get("rule_out")
        if not r.get("done") or not o or k not in (r.get("strategies") or []): continue
        n += 1; s += o["ret_bp"]
        if o["win"]: wins += 1; lw += o["ret_bp"]; nw += 1
        else: ll += -o["ret_bp"]; nl += 1
    return dict(n=n, wins=wins, win=round(wins / n, 4) if n else None, mean_bp=round(s / n, 2) if n else None,
                holdout_n=(v or {}).get("n") or 0, ledger_n=nw + nl, holdout_loss_ok=None if not v else (v.get("avg_loss_bp") or 0) <= (v.get("avg_win_bp") or 0))


def judge(k: str, expected_win: float | None, fw: dict) -> dict:
    if not fw["n"] or fw["n"] < MIN_N or expected_win is None:
        return dict(fw, status="insufficient", expected_win=expected_win, p=None, why=f"실전 표본 {fw['n']}건 < {MIN_N}건")
    p = binom_cdf(fw["wins"], fw["n"], expected_win)
    bad_money = (fw["mean_bp"] or 0) <= 0 and fw.get("holdout_loss_ok") is False
    st = "pause" if p < P_PAUSE or bad_money else "watch" if p < P_WATCH else "ok"
    why = (f"실전 승률 {fw['win']:.0%} ({fw['n']}건) vs 기대 {expected_win:.0%}: 우연일 확률 {p:.1%}"
           + (" · 거래당 손실이고 평균 손실 > 평균 이익" if bad_money else ""))
    return dict(fw, status=st, expected_win=expected_win, p=round(p, 4), why=why)
