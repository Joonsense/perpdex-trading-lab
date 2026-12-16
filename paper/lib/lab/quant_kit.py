"""Quant methods for the lab (2026-11-07, owner "금융 방법론, 퀀트 방법론, 분석론, 금융 기법들을 다양하게 조합하고 삽입").
RESEARCH ONLY, pure functions on arrays of returns (fractions of equity, one per event unless said otherwise); numpy and the
standard library only (no scipy in the venv). lab.crash_portfolio combines them on the crash books.

  risk_metrics    CAGR, max DD, Calmar, Ulcer index, Sharpe / Sortino per event, Omega(0), skew, excess kurtosis, tail ratio,
                  historical VaR / CVaR (expected shortfall) at 95 / 99 %, Cornish-Fisher VaR 99 % (skew and fat-tail corrected)
  gpd_tail        extreme value theory: peaks over threshold, generalized Pareto fit by probability-weighted moments (Hosking &
                  Wallis 1987), return levels "the loss of a 1-in-m event" (m events, then read in years by the event rate)
  psr / min_trl   probabilistic Sharpe ratio and minimum track record length (Bailey & Lopez de Prado 2012): P(true SR > SR*)
                  with skew and kurtosis, and how many observations it takes to say SR > SR* at 95 %
  dsr             deflated Sharpe ratio (Bailey & Lopez de Prado 2014): PSR against the best SR expected from N tries with no edge
  sprt            Wald sequential probability ratio test, mean = mu1 against mean = 0 (normal, known sd): accept / reject / go on
  bayes_edge      normal-normal posterior of the mean event return (prior from the replay, shrunk) after live events: P(mean > 0)
  beta_win        beta-binomial posterior of the win rate (prior = replay win rate worth `weight` pseudo trades)
  sizing_policy   one path under a sizing policy: fixed fraction, vol target, drawdown throttle (CPPI-like), all capped
  max_growth_w    multi-asset Kelly: weights on the simplex grid maximizing mean log growth
"""
from __future__ import annotations
import math
from statistics import NormalDist
import numpy as np

LIVE = False
N01 = NormalDist()
EULER = 0.5772156649015329


def _moments(r: np.ndarray) -> tuple:
    m, s = float(np.mean(r)), float(np.std(r, ddof=1))
    if s == 0: return m, s, 0.0, 3.0
    z = (r - m) / s
    return m, s, float(np.mean(z ** 3)), float(np.mean(z ** 4))


def drawdowns(eq: np.ndarray) -> np.ndarray:
    return eq / np.maximum.accumulate(eq) - 1


def risk_metrics(r: np.ndarray, years: float) -> dict:
    r = np.asarray(r, float); eq = np.cumprod(1 + r); dd = drawdowns(np.r_[1.0, eq])
    m, s, sk, ku = _moments(r)
    cagr = eq[-1] ** (1 / years) - 1 if eq[-1] > 0 else -1.0
    down = r[r < 0]; dsd = math.sqrt(float(np.mean(np.minimum(r, 0) ** 2))) if len(r) else 0.0
    q = lambda a: float(np.quantile(r, a))
    var95, var99 = -q(0.05), -q(0.01)
    cvar = lambda a: -float(r[r <= np.quantile(r, a)].mean())
    z = N01.inv_cdf(0.01)
    zcf = z + (z * z - 1) * sk / 6 + (z ** 3 - 3 * z) * (ku - 3) / 24 - (2 * z ** 3 - 5 * z) * sk * sk / 36
    gains, losses = r[r > 0].sum(), -down.sum()
    return dict(n=int(len(r)), cagr=round(cagr, 4), max_dd=round(float(dd.min()), 4), calmar=round(cagr / -dd.min(), 2) if dd.min() < 0 else None,
                ulcer=round(math.sqrt(float(np.mean(dd ** 2))), 4), sharpe_ev=round(m / s, 3) if s else None,
                sortino_ev=round(m / dsd, 3) if dsd else None, omega=round(gains / losses, 2) if losses > 0 else None,
                skew=round(sk, 2), ex_kurt=round(ku - 3, 2), tail_ratio=round(q(0.95) / -q(0.05), 2) if q(0.05) < 0 else None,
                var95=round(var95, 4), cvar95=round(cvar(0.05), 4), var99=round(var99, 4), cvar99=round(cvar(0.01), 4),
                cf_var99=round(-(m + zcf * s), 4))


def gpd_tail(r: np.ndarray, per_year: float, q_thr: float = 0.85, return_years=(5, 10, 20)) -> dict:
    """Losses L = -r; exceedances over the q_thr quantile of L fitted by a generalized Pareto (PWM). xi > 0 = fat tail."""
    L = -np.asarray(r, float); u = float(np.quantile(L, q_thr)); y = np.sort(L[L > u] - u); n, N = len(y), len(L)
    if n < 8: return dict(status="too few exceedances", n_exc=n)
    a0 = float(y.mean()); a1 = float(np.mean(y * (n - 1 - np.arange(n)) / (n - 1)))
    k = a0 / (a0 - 2 * a1) - 2; beta = 2 * a0 * a1 / (a0 - 2 * a1); xi = -k
    def level(m_events: float) -> float:
        p = n / N * m_events                                       # expected exceedances in m events
        return u + (beta / xi * (p ** xi - 1) if abs(xi) > 1e-6 else beta * math.log(p))
    return dict(status="ok", threshold=round(u, 4), n_exc=n, xi=round(xi, 3), beta=round(beta, 4),
                **{f"loss_1_in_{y_}y": round(level(y_ * per_year), 4) for y_ in return_years},
                worst_seen=round(float(L.max()), 4))


def psr(r: np.ndarray, sr_star: float = 0.0) -> float:
    m, s, sk, ku = _moments(np.asarray(r, float)); sr = m / s if s else 0.0; n = len(r)
    den = math.sqrt(max(1 - sk * sr + (ku - 1) / 4 * sr * sr, 1e-12))
    return N01.cdf((sr - sr_star) * math.sqrt(n - 1) / den)


def min_trl(r: np.ndarray, sr_star: float = 0.0, conf: float = 0.95) -> float | None:
    m, s, sk, ku = _moments(np.asarray(r, float)); sr = m / s if s else 0.0
    if sr <= sr_star: return None
    return 1 + (1 - sk * sr + (ku - 1) / 4 * sr * sr) * (N01.inv_cdf(conf) / (sr - sr_star)) ** 2


def expected_max_sr(n_trials: int, var_sr: float) -> float:
    """Best SR expected from n_trials independent no-edge tries whose SRs spread with variance var_sr (False Strategy Theorem)."""
    if n_trials < 2: return 0.0
    return math.sqrt(var_sr) * ((1 - EULER) * N01.inv_cdf(1 - 1 / n_trials) + EULER * N01.inv_cdf(1 - 1 / (n_trials * math.e)))


def dsr(r: np.ndarray, n_trials: int, var_sr: float) -> dict:
    sr0 = expected_max_sr(n_trials, var_sr); m, s, _, _ = _moments(np.asarray(r, float))
    return dict(sr=round(m / s, 3), sr0=round(sr0, 3), dsr=round(psr(r, sr0), 4), psr0=round(psr(r, 0.0), 4), n_trials=n_trials)


def sprt(live: np.ndarray, mu1: float, sd: float, alpha: float = 0.05, beta: float = 0.2) -> dict:
    """H0 mean 0 vs H1 mean mu1 (> 0). llr_i = (mu1 x_i - mu1^2 / 2) / sd^2. Wald ASN under H1 for the expected length."""
    A, B = math.log((1 - beta) / alpha), math.log(beta / (1 - alpha))
    x = np.asarray(live, float); llr = float(np.sum((mu1 * x - mu1 * mu1 / 2) / sd ** 2)) if len(x) else 0.0
    d1 = mu1 * mu1 / (2 * sd * sd)
    asn1 = ((1 - beta) * A + beta * B) / d1; asn0 = ((1 - alpha) * B + alpha * A) / -d1
    st = "엣지 있음 채택" if llr >= A else "엣지 없음 채택" if llr <= B else "계속 관찰"
    return dict(n=int(len(x)), llr=round(llr, 3), upper=round(A, 3), lower=round(B, 3), status=st,
                expected_n_if_edge=round(asn1, 1), expected_n_if_none=round(asn0, 1), alpha=alpha, beta=beta)


def bayes_edge(prior_r: np.ndarray, live: np.ndarray, shrink: float = 0.5, prior_n: float | None = None) -> dict:
    """Mean event return mu ~ N(shrink x replay mean, sd^2 / prior_n), event ~ N(mu, sd^2), sd from the replay. prior_n defaults to
    the replay's own event count (no free knob: the prior is exactly as sure as the replay), the mean halved (the usual 50 %
    backtest haircut, Harvey & Liu 2015). Posterior after the live events: mean, 90 % interval, P(mu > 0)."""
    sd = float(np.std(prior_r, ddof=1)); m0 = shrink * float(np.mean(prior_r)); x = np.asarray(live, float); n = len(x)
    prior_n = float(len(prior_r)) if prior_n is None else prior_n
    prec = prior_n / sd ** 2 + n / sd ** 2; mean = (prior_n * m0 + x.sum()) / (prior_n + n); ps = math.sqrt(1 / prec)
    return dict(prior_mean=round(m0, 4), post_mean=round(mean, 4), lo90=round(mean - 1.645 * ps, 4), hi90=round(mean + 1.645 * ps, 4),
                p_pos=round(1 - N01.cdf(-mean / ps), 3), live_n=n, prior_n=prior_n, shrink=shrink)


def beta_win(prior_win: float, live_wins: int, live_n: int, weight: float = 10.0) -> dict:
    a, b = prior_win * weight + live_wins, (1 - prior_win) * weight + live_n - live_wins
    m = a / (a + b); sd = math.sqrt(a * b / ((a + b) ** 2 * (a + b + 1)))
    return dict(post_win=round(m, 3), lo90=round(max(m - 1.645 * sd, 0), 3), hi90=round(min(m + 1.645 * sd, 1), 3), live=f"{live_wins}/{live_n}")


def sizing_policy(r: np.ndarray, policy: str, base: float, cap: float, vol_window: int = 12, dd_cut: float = 0.10) -> np.ndarray:
    """Equity path of lev-free event returns r under a policy. fixed: base. voltarget: base x (long-run sd / trailing sd), only past
    events. throttle: base, halved while the drawdown is beyond dd_cut, quartered beyond 2 x dd_cut. Every lev capped at cap."""
    eq, peak, out, sd_all = 1.0, 1.0, [], float(np.std(r)) or 1.0
    for i, x in enumerate(r):
        lev = base
        if policy == "voltarget" and i >= vol_window:
            s = float(np.std(r[i - vol_window:i])); lev = base * sd_all / s if s > 0 else base
        elif policy == "throttle":
            dd = eq / peak - 1; lev = base * (0.25 if dd <= -2 * dd_cut else 0.5 if dd <= -dd_cut else 1.0)
        lev = min(lev, cap); eq *= 1 + lev * x; peak = max(peak, eq); out.append(eq)
    return np.asarray(out)


def simplex_grid(k: int, step: float = 0.05) -> np.ndarray:
    n = int(round(1 / step)); out = []
    def rec(pre, left, d):
        if d == k - 1: out.append(pre + [left]); return
        for i in range(left + 1): rec(pre + [i], left - i, d + 1)
    rec([], n, 0)
    return np.asarray(out, float) / n


def max_growth_w(R: np.ndarray, gross: float, step: float = 0.05) -> np.ndarray:
    """R: events x books (lev-free). Weights w on the simplex, each book's lev = gross x w; maximizes mean log(1 + R @ lev)."""
    G = simplex_grid(R.shape[1], step); g = np.mean(np.log1p(np.clip(R @ (G.T * gross), -0.99, None)), axis=0)
    return G[int(np.argmax(g))]
