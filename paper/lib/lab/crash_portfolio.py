"""The three crash books as one wallet, read with the quant kit (2026-11-07, owner "응 [세 책 묶음] 그리고 시뮬레이션, 금융 방법론,
퀀트 방법론, 분석론, 금융 기법들을 다양하게 조합하고 삽입해서 보고 싶다"). RESEARCH ONLY: reads the five-year replays of the live
books (lab.montecarlo.replay_trades), their live paper trades and state/lab/trials.jsonl; writes state/lab/crash_portfolio.json
and a chronicle line. Changes no rule, book, size, wallet or order.

The books today are three separate $100 paper books, each trade 0.2 x its own equity, at most 6 open each. Put in one wallet they
fire on the same crash days (and b2 is a looser copy of the base rule: often the same coin on the same bar). Sections:
  overlap      how often the books fire together, correlation of their event returns, same coin same hour base vs b2
  alloc        allocations at the same total lev per trade (sum 0.6 = today's three books): equal, inverse volatility (risk parity),
               max growth (multi-asset Kelly), max growth resampled (Michaud: the average of the optimum over month-block resamples,
               less fitted to one history), and the single books. Each: 5-year metrics (quant_kit.risk_metrics), month-block
               bootstrap of 1 year and 5 years (median, 5 %, loss chance, chance of the book's 30 % kill), worst gross exposure
  tail         extreme value fit of the wallet's event losses (1-in-5/10/20-year event) and named stress months (LUNA, 3AC, FTX,
               2024-08 carry unwind, 2025-10-10)
  sizing       sizing policies on the wallet over 5-year block paths: fixed, half / quarter Kelly, volatility target, drawdown throttle
  evidence     per book: PSR, minimum track record (events), deflated Sharpe against the lab's tries (trial SR spread approximated
               from each trial's win rate and average win / loss), SPRT, Bayesian posterior and win-rate posterior on the live trades
Past results resampled, not a promise."""
from __future__ import annotations
import json, math, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = "state/lab/crash_portfolio.json"
TOTAL = 0.6                  # today's three books at 0.2 x each
KILL = 0.30                  # lib/micro_scalp/core.py BOOK_PARAMS lighter_crash max_drawdown_pct
NSIM = 3000
NRESAMPLE = 300
STRESS = {"LUNA 2022-05": "2022-05", "3AC 2022-06": "2022-06", "FTX 2022-11": "2022-11", "엔 캐리 청산 2024-08": "2024-08",
          "10-10 폭락 2025-10": "2025-10"}


def joint(trades: dict) -> pd.DataFrame:
    """One row per joint event (any book's trade within 3 h of the previous): entry, period, month, r_<book>, n_<book>."""
    a = pd.concat([t.assign(book=b) for b, t in trades.items()]).sort_values("entry").reset_index(drop=True)
    a["ev"] = np.r_[0, np.cumsum(np.diff(a.entry.values) > np.timedelta64(3 * 3600, "s"))]
    g = a.groupby("ev"); out = pd.DataFrame(dict(entry=g.entry.min(), period=g.period.first()))
    for b in trades:
        s = a[a.book == b].groupby("ev"); out[f"r_{b}"] = (s.bp.sum() / 1e4).reindex(out.index).fillna(0.0)
        out[f"n_{b}"] = s.size().reindex(out.index).fillna(0).astype(int)
    out["month"] = out.entry.dt.strftime("%Y-%m")
    return out.reset_index(drop=True)


HOLD_H = {"lighter_crash": 1.0, "lighter_crash_b2": 1.0, "lighter_crash4h": 4.0}


def max_gross(trades: dict, lev: dict) -> float:
    """Largest sum of open notional (x equity) at any moment: each trade open from entry for its book's hold."""
    ev = []
    for b, t in trades.items():
        if lev.get(b, 0) <= 0: continue
        for e in t.entry: ev += [(e, lev[b]), (e + pd.Timedelta(hours=HOLD_H.get(b, 1.0)), -lev[b])]
    cur = best = 0.0
    for _, d in sorted(ev, key=lambda x: (x[0], x[1])): cur += d; best = max(best, cur)
    return round(best, 2)


def month_blocks(J: pd.DataFrame, books: list, start="2021-10", end="2026-09") -> list:
    months = pd.period_range(start, end, freq="M").strftime("%Y-%m"); by = {m: g for m, g in J.groupby("month")}
    return [by[m][[f"r_{b}" for b in books]].values if m in by else np.zeros((0, len(books))) for m in months]


def sim(blocks: list, lev: np.ndarray, rng, months: int, nsim: int = NSIM, block: float = 3.0) -> dict:
    from lab import montecarlo as MC
    rs, dds = [], []
    for _ in range(nsim):
        idx = MC.stationary_idx(rng, len(blocks), months, block)
        r = np.concatenate([blocks[i] for i in idx]) @ lev if months else np.zeros(0)
        eq = np.cumprod(1 + np.clip(r, -0.99, None)); dd = (eq / np.maximum.accumulate(np.r_[1.0, eq])[1:] - 1).min() if len(eq) else 0.0
        rs.append((eq[-1] if len(eq) else 1.0) - 1); dds.append(min(dd, 0.0))
    rs, dds = np.asarray(rs), np.asarray(dds); yrs = months / 12
    q = lambda a, p: round(float(np.quantile(a, p)), 4)
    return dict(cagr_p50=round(float(np.median(1 + rs) ** (1 / yrs) - 1), 4), cagr_p5=round(float(np.quantile(1 + rs, 0.05) ** (1 / yrs) - 1), 4),
                p_loss=round(float(np.mean(rs < 0)), 3), dd_p50=q(dds, 0.5), dd_p5=q(dds, 0.05), p_kill=round(float(np.mean(dds <= -KILL)), 3))


def trial_sr_var(sw: str) -> tuple:
    """Per-trade SR of every logged lab try, sd approximated from win rate and average win / loss (lower bound of the true sd)."""
    p = f"{sw}/state/lab/trials.jsonl"; srs = []
    if os.path.exists(p):
        for l in open(p):
            try: x = json.loads(l).get("is_") or {}
            except Exception: continue
            w, m, aw, al = x.get("win"), x.get("mean_bp"), x.get("avg_win_bp"), x.get("avg_loss_bp")
            if None in (w, m, aw, al): continue
            v = w * aw ** 2 + (1 - w) * al ** 2 - m ** 2
            if v > 0: srs.append(m / math.sqrt(v))
    return len(srs), (float(np.var(srs, ddof=1)) if len(srs) > 1 else 0.0)


def run(sw: str = SW, seed: int = 11, trades: dict | None = None) -> dict:
    from lab import montecarlo as MC, quant_kit as Q
    rng = np.random.default_rng(seed); books = list(MC.BOOKS)
    trades = trades or {b: MC.replay_trades(sw, b) for b in books}
    J = joint(trades); R = J[[f"r_{b}" for b in books]].values; N = J[[f"n_{b}" for b in books]].values
    blocks = month_blocks(J, books); years = len(blocks) / 12; per_year = len(J) / years

    # overlap
    act = R != 0; co = {}
    for i, a in enumerate(books):
        for j, b in enumerate(books):
            if j <= i: continue
            both = act[:, i] & act[:, j]
            co[f"{a}~{b}"] = dict(share_of_a=round(float(both.sum() / max(act[:, i].sum(), 1)), 3),
                                  corr=round(float(np.corrcoef(R[both, i], R[both, j])[0, 1]), 3) if both.sum() > 2 else None)
    k = lambda t: set(zip(t.coin, t.entry.dt.floor("h")))
    same = len(k(trades[books[0]]) & k(trades[books[1]])) / max(len(trades[books[0]]), 1)

    # allocations (lev per trade per book, summing to TOTAL)
    sd = R.std(axis=0, where=act) if hasattr(np, "std") else R.std(axis=0)
    iv = (1 / sd) / (1 / sd).sum()
    mg = Q.max_growth_w(R, TOTAL)
    mres = []
    for _ in range(NRESAMPLE):
        idx = MC.stationary_idx(rng, len(blocks), len(blocks), 3.0); Rb = np.concatenate([blocks[i] for i in idx])
        if len(Rb): mres.append(Q.max_growth_w(Rb, TOTAL, step=0.1))
    mich = np.mean(mres, axis=0)
    allocs = {"지금 (각 0.2)": np.ones(len(books)) / len(books), "역변동성 (리스크 패리티)": iv, "최대 성장 (켈리)": mg,
              "최대 성장 재표본 평균 (Michaud)": mich}
    for i, b in enumerate(books): allocs[f"{b} 하나만"] = np.eye(len(books))[i]
    alloc = {}
    for name, w in allocs.items():
        lev = TOTAL * w if "하나만" not in name else 0.2 * w
        r = R @ lev
        alloc[name] = dict(lev={b: round(float(x), 3) for b, x in zip(books, lev)}, full=Q.risk_metrics(r, years),
                           y1=sim(blocks, lev, rng, 12), y5=sim(blocks, lev, rng, 60), max_gross=max_gross(trades, dict(zip(books, lev))))

    # tail and stress (today's allocation)
    lev_now = TOTAL * allocs["지금 (각 0.2)"]; r_now = R @ lev_now
    tail = Q.gpd_tail(r_now, per_year)
    stress = {}
    for nm, m in STRESS.items():
        g = J[J.month == m]; rr = g[[f"r_{b}" for b in books]].values @ lev_now
        stress[nm] = dict(events=int(len(g)), month_ret=round(float(np.prod(1 + rr) - 1), 4), worst_event=round(float(rr.min()), 4) if len(rr) else None)
    worst_m = J.assign(p=r_now).groupby("month").p.apply(lambda x: float(np.prod(1 + x) - 1)).sort_values()
    stress["가장 나쁜 달 3개"] = {m: round(v, 4) for m, v in worst_m.head(3).items()}

    # sizing policies on today's wallet (lev-free wallet return = equal-weight sum, scaled by each policy's base)
    rw = R.sum(axis=1)                                                    # 1 x per trade in every book
    kel = MC.kelly(rw)
    pol = {"고정 0.2": ("fixed", 0.2), f"켈리 절반 {kel / 2:.2f}": ("fixed", kel / 2), f"켈리 4분의 1 {kel / 4:.2f}": ("fixed", kel / 4),
           "변동성 목표 0.2": ("voltarget", 0.2), "낙폭 감속 0.2 (10%·20%)": ("throttle", 0.2)}
    sizing = {}
    for nm, (p, base) in pol.items():
        cg, dd, kill = [], [], []
        for _ in range(1000):
            idx = MC.stationary_idx(rng, len(blocks), 60, 3.0); rb = np.concatenate([blocks[i] for i in idx]).sum(axis=1)
            eq = Q.sizing_policy(rb, p, base, cap=1.0) if len(rb) else np.ones(1)
            d = (eq / np.maximum.accumulate(np.r_[1.0, eq])[1:] - 1).min(); cg.append(eq[-1] ** (1 / 5) - 1); dd.append(d); kill.append(d <= -KILL)
        sizing[nm] = dict(base=round(base, 3), cagr_p50=round(float(np.median(cg)), 4), cagr_p5=round(float(np.quantile(cg, 0.05)), 4),
                          dd_p50=round(float(np.median(dd)), 4), dd_p5=round(float(np.quantile(dd, 0.05)), 4), p_kill_5y=round(float(np.mean(kill)), 3))

    # evidence per book
    n_tr, v_sr = trial_sr_var(sw); evidence = {}
    for b in books:
        t = trades[b]; ev = MC.group_events(t).r.values; tr = t.bp.values / 1e4
        live = MC.live_events(sw, b); lr = np.array([e["r"] for e in live]); lt = MC_live_trades(sw, b)
        d = Q.dsr(tr, max(n_tr, 2), v_sr); d["note"] = "거래 단위 SR, 시도들의 SR 흩어짐은 승률·평균 손익으로 근사"
        evidence[b] = dict(events=int(len(ev)), psr_events=round(Q.psr(ev), 4), min_trl_events=round(Q.min_trl(ev), 1) if Q.min_trl(ev) else None,
                           dsr_trades=d, sprt=Q.sprt(lr, 0.5 * float(ev.mean()), float(ev.std(ddof=1))),
                           bayes=Q.bayes_edge(ev, lr), win=Q.beta_win(float(np.mean(tr > 0)), int(np.sum(lt > 0)), int(len(lt))),
                           metrics=Q.risk_metrics(ev * 0.2, years))

    now = alloc["지금 (각 0.2)"]; best = max(alloc.items(), key=lambda kv: (kv[1]["y5"]["cagr_p5"]))
    why = (f"지갑 하나 (각 0.2): 5년 CAGR {now['full']['cagr']:+.1%}, 최대낙폭 {now['full']['max_dd']:.1%}, 1년 손실 확률 {now['y1']['p_loss']:.0%}, "
           f"5년 중 30% 정지 확률 {now['y5']['p_kill']:.0%}, 최대 총노출 {now['max_gross']}x · 같은 날 겹침 {co[f'{books[0]}~{books[1]}']['share_of_a']:.0%} · "
           f"10년에 한 번 이벤트 손실 {tail.get('loss_1_in_10y')} · 5년 하위 5% 기준 최선 배분 {best[0]}")
    res = dict(at=time.time(), books=books, total_lev=TOTAL, events=int(len(J)), years=round(years, 2), overlap=dict(pairs=co, same_coin_hour_base_b2=round(same, 3)),
               alloc=alloc, tail=tail, stress=stress, kelly_wallet=round(kel, 2), sizing=sizing, evidence=evidence,
               trials_for_dsr=dict(n=n_tr, var_sr=round(v_sr, 5)), why=why, research_only=True)
    p = f"{sw}/{OUT}"; os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "crash_portfolio", dict(why=why, alloc={k: dict(lev=v["lev"], y5=v["y5"]) for k, v in alloc.items()},
                                                       tail=tail, sizing=sizing, evidence={b: dict(dsr=v["dsr_trades"]["dsr"], sprt=v["sprt"]["status"],
                                                                                                   p_pos=v["bayes"]["p_pos"]) for b, v in evidence.items()}))
    except Exception:
        pass
    return res


def MC_live_trades(sw: str, book: str) -> np.ndarray:
    p = f"{sw}/state/micro_scalp/trades.jsonl"
    if not os.path.exists(p): return np.zeros(0)
    return np.array([json.loads(l)["net_bp"] for l in open(p) if l.strip() and json.loads(l).get("book") == book and json.loads(l).get("net_bp") is not None], float)


if __name__ == "__main__":
    print(run()["why"])
