"""Review board of the crash books: mathematician and senior-trader judges, plus a knob study (2026-11-07, owner "수학자 페르소나
몇 개 삽입해서 판별, 시니어 트레이더도 몇 개, 변수를 최대한 제거, 그때그때 합리적인 것으로 적용"). RESEARCH ONLY.

Deterministic, no LLM (CLAUDE.md lock 2026-10-16: no new AI panels or agent loops; same form as learn.committee). A judge is a
school of method, not an impersonated person: one question, the numbers it reads (state/lab/montecarlo.json,
state/lab/crash_portfolio.json, the knob study below), a fixed threshold, a verdict 통과 / 주의 / 탈락 and one line of why.
Thresholds are textbook conventions (5 % tests, half Kelly, kill line of the book), written here once; changing one is a commit.

Knob study ("변수 제거"): the crash rule has two knobs, k (the coin's 1 h drop in sigma) and btc (BTC's 1 h drop). The base rule is
replayed on a grid around its values, and with k removed (k = 0: any coin that fell while BTC dumped). The 4 h rule likewise
(K and BTC 4 h). Read: share of neighbours with a positive event mean (a plateau, not a peak), and how much of the event mean the
one-knob rule keeps. If the one-knob rule keeps most of it, the second knob is not earning its place.
Writes state/lab/crash_review.json and a chronicle line; changes no rule, book, size or order."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = "state/lab/crash_review.json"
GRID_1H = dict(k=(0.0, 4.6, 5.0, 5.4, 5.8, 6.2), btc=(0.020, 0.024, 0.028, 0.032, 0.036))
GRID_4H = dict(k=(0.0, 4.6, 5.0, 5.4, 5.8, 6.2), btc=(0.035, 0.04, 0.05, 0.06, 0.07))
PASS, WARN, FAIL = "통과", "주의", "탈락"


def _ev_stats(t: pd.DataFrame) -> dict:
    from lab import montecarlo as MC
    if not len(t): return dict(n_events=0, mean=None, t=None)
    r = MC.group_events(t.assign(entry=pd.to_datetime(t.entry, utc=True))).r.values
    return dict(n_events=int(len(r)), mean=round(float(r.mean()), 4),
                t=round(float(r.mean() / (r.std(ddof=1) / np.sqrt(len(r)))), 2) if len(r) > 2 and r.std() > 0 else None)


def knob_study(sw: str = SW) -> dict:
    from lab import crash_ev as C, crash_horizons as CH
    out = {}
    g = {}
    for k in GRID_1H["k"]:
        for b in GRID_1H["btc"]: g[f"{k}|{b}"] = _ev_stats(C.trades(sw, dict(k=k, btc=b)))
    out["1h"] = _read(g, f"{C.PARAMS['k']}|{C.PARAMS['btc']}", GRID_1H)
    g = {}; saved = (dict(CH.K_H), dict(CH.BTC_H))
    try:
        for k in GRID_4H["k"]:
            for b in GRID_4H["btc"]:
                CH.K_H["4h"], CH.BTC_H["4h"] = k, b; g[f"{k}|{b}"] = _ev_stats(CH.trades(sw, "4h", 1.0).rename(columns={"dec": "entry"}))
    finally:
        CH.K_H.clear(); CH.K_H.update(saved[0]); CH.BTC_H.clear(); CH.BTC_H.update(saved[1])
    out["4h"] = _read(g, f"{saved[0]['4h']}|{saved[1]['4h']}", GRID_4H)
    return out


def _read(g: dict, reg: str, grid: dict) -> dict:
    """Base coins only for the 1 h rule (the extended coins have their own cost path), all coins for the 4 h rule, no slot cap:
    the shape of the surface, not the book's dollars."""
    nb = {k: v for k, v in g.items() if not k.startswith("0.0|") and v["mean"] is not None}
    pos = float(np.mean([v["mean"] > 0 for v in nb.values()])) if nb else None
    r = g.get(reg, {}); b = reg.split("|")[1]; one = g.get(f"0.0|{b}", {})
    keep = round(one["mean"] / r["mean"], 2) if r.get("mean") and one.get("mean") is not None else None
    means = [v["mean"] for v in nb.values()]
    return dict(registered=reg, grid=g, share_positive=round(pos, 3) if pos is not None else None,
                registered_rank=int(sorted(means, reverse=True).index(r["mean"]) + 1) if r.get("mean") in means else None, n_neighbours=len(nb),
                one_knob=dict(rule=f"k 제거, btc {b}", **one), one_knob_keeps=keep,
                one_knob_t_vs_registered=(one.get("t"), r.get("t")))


def _j(name: str, school: str, verdict: str, why: str, numbers: dict) -> dict:
    return dict(judge=name, school=school, verdict=verdict, why=why, numbers=numbers)


def judges_book(b: str, mc: dict, ev: dict, knob: dict | None) -> list:
    y = mc["year"]["0.2"]["block"]; k = mc["kelly"]; sel = mc["selection"]; hc = mc["haircut"]; rg = mc["regime"]
    out = []
    # mathematicians / statisticians
    v = PASS if 0.2 <= 0.5 * k["p5"] and y["p_dd_20"] < 0.05 else WARN if 0.2 <= k["p5"] else FAIL
    out.append(_j("확률론자", "켈리 기준·파산 확률 (Kelly 1956, Thorp)", v, f"비중 0.2배 = 켈리 하위5% {k['p5']}배의 {0.2 / k['p5']:.2f}배, 1년 20% 낙폭 확률 {y['p_dd_20']:.1%}",
                  dict(kelly_p5=k["p5"], p_dd_20=y["p_dd_20"])))
    d = ev["dsr_trades"]["dsr"]
    v = PASS if sel["p_sidak_normal"] < 0.05 or d > 0.95 else WARN if ev["psr_events"] > 0.95 else FAIL
    out.append(_j("다중검정 통계학자", "선택 편향 보정 (Sidak, 축소 샤프 Bailey·Lopez de Prado)", v,
                  f"이벤트 p {sel['p_normal']} → {sel['trials']}회 보정 {sel['p_sidak_normal']}, 축소 샤프 {d}, 보정 전 PSR {ev['psr_events']}",
                  dict(p_sidak=sel["p_sidak_normal"], dsr=d, psr=ev["psr_events"])))
    v = PASS if sel["events"] >= 100 else WARN if sel["events"] >= 50 else FAIL
    out.append(_j("표본 크기 심사관", "최소 기록 길이 (Bailey·Lopez de Prado 2012)", v,
                  f"5년 이벤트 {sel['events']}건, 확인에 필요한 최소 {ev['min_trl_events']}건", dict(events=sel["events"], min_trl=ev["min_trl_events"])))
    bz = ev["bayes"]
    v = PASS if bz["p_pos"] >= 0.8 else WARN if bz["p_pos"] >= 0.6 else FAIL
    out.append(_j("베이즈 통계학자", "사전 = 재생 평균 절반 (백테스트 50% 감액), 재생 이벤트 수만큼의 확신 · 실시간으로 갱신", v,
                  f"P(엣지 > 0) {bz['p_pos']}, 사후 평균 {bz['post_mean']:+.2%} (90% {bz['lo90']:+.2%}~{bz['hi90']:+.2%}), 실시간 {bz['live_n']}건",
                  dict(p_pos=bz["p_pos"])))
    if knob:
        keep = knob["one_knob_keeps"]; sp = knob["share_positive"]
        v = PASS if sp is not None and sp >= 0.8 and (keep is None or keep < 0.7) else WARN if sp is not None and sp >= 0.6 else FAIL
        extra = (f" · k 를 없앤 규칙이 엣지의 {keep:.0%} 유지 → 손잡이 하나로 충분" if keep is not None and keep >= 0.7 else
                 f" · k 를 없애면 엣지 {keep:.0%} 만 남음 → k 는 제 몫을 함" if keep is not None else "")
        out.append(_j("단순성 심사관", "오컴의 면도날·고원 검사 (손잡이를 흔들고, 없애 본다)", v,
                      f"이웃 {knob['n_neighbours']}칸 중 이벤트 평균 플러스 {sp:.0%}, 등록값 순위 {knob['registered_rank']}위{extra}",
                      dict(share_positive=sp, one_knob_keeps=keep, rank=knob["registered_rank"])))
    # senior traders
    v = PASS if hc["0.5"]["p_loss"] <= 0.3 and rg["bull"]["p_loss"] <= 0.2 else WARN if hc["0.5"]["p_loss"] <= 0.45 else FAIL
    out.append(_j("국면·혼잡 트레이더", "엣지가 반으로 줄거나 강세장만 이어질 때", v,
                  f"엣지 절반 1년 손실 확률 {hc['0.5']['p_loss']:.0%}, 강세장만 {rg['bull']['p_loss']:.0%}, 엣지 0 이면 {hc['0.0']['p_loss']:.0%}",
                  dict(half=hc["0.5"]["p_loss"], bull=rg["bull"]["p_loss"])))
    c = mc["cone"]
    v = (WARN if c["live_events"] < 5 else PASS) if c.get("live_pct") is None or c["live_pct"] >= 0.05 else FAIL
    out.append(_j("실전 트레이더", "실시간 장부가 재생 분포 안에 있나 (SPRT 포함)", v,
                  f"실시간 {c['live_events']}건, 분포 {c.get('live_pct', 0):.0%} 지점, SPRT {ev['sprt']['status']} (엣지면 평균 {ev['sprt']['expected_n_if_edge']}건에 결론)",
                  dict(live_pct=c.get("live_pct"), sprt=ev["sprt"]["status"])))
    return out


def judges_wallet(pf: dict) -> list:
    now = pf["alloc"]["지금 (각 0.2)"]; t = pf["tail"]; out = []
    v = PASS if t.get("loss_1_in_20y", 1) < 0.30 else WARN if t.get("loss_1_in_10y", 1) < 0.30 else FAIL
    out.append(_j("극단값 이론가", "일반화 파레토 꼬리 (Pickands·Balkema·de Haan)", v,
                  f"꼬리 지수 {t.get('xi')}, 이벤트 하나 손실 5년에 한 번 {t.get('loss_1_in_5y'):.1%}, 10년 {t.get('loss_1_in_10y'):.1%}, 20년 {t.get('loss_1_in_20y'):.1%} (정지선 30%)",
                  dict(xi=t.get("xi"), y10=t.get("loss_1_in_10y"), y20=t.get("loss_1_in_20y"))))
    v = PASS if now["max_gross"] <= 3 and now["y5"]["p_kill"] < 0.05 else WARN if now["y5"]["p_kill"] < 0.1 else FAIL
    out.append(_j("리스크 매니저", "총노출·정지선 도달 확률·스트레스 달", v,
                  f"최대 동시 노출 {now['max_gross']}배, 5년 정지 확률 {now['y5']['p_kill']:.1%}, 최악 이벤트 FTX {pf['stress']['FTX 2022-11']['worst_event']:.1%} · 엔 캐리 {pf['stress']['엔 캐리 청산 2024-08']['worst_event']:.1%}",
                  dict(gross=now["max_gross"], p_kill=now["y5"]["p_kill"])))
    pair = pf["overlap"]["pairs"]["lighter_crash~lighter_crash_b2"]
    v = FAIL if pair["corr"] > 0.8 else WARN if pair["corr"] > 0.5 else PASS
    out.append(_j("포트폴리오 매니저", "중복 노출 (같은 날·같은 코인)", v,
                  f"기본·b2 상관 {pair['corr']}, 같은 코인 같은 시간 {pf['overlap']['same_coin_hour_base_b2']:.0%} → 한 지갑이면 같은 베팅을 두 번",
                  dict(corr=pair["corr"], same=pf["overlap"]["same_coin_hour_base_b2"])))
    sz = pf["sizing"]; best = min(sz.items(), key=lambda kv: (kv[1]["p_kill_5y"], -kv[1]["cagr_p5"]))
    out.append(_j("사이징 트레이더", "고정·켈리 분할·변동성 목표·낙폭 감속 비교", PASS if best[1]["p_kill_5y"] < 0.05 else WARN,
                  " · ".join(f"{k} 정지 {v['p_kill_5y']:.0%}" for k, v in sz.items()) + f" → {best[0]}", dict(best=best[0])))
    return out


def recommend(books: dict, wallet: list, pf: dict, knob: dict) -> list:
    """Reasonable, applicable now (paper): each line names what it would change; nothing is changed here."""
    rec = []
    if any(j["judge"] == "포트폴리오 매니저" and j["verdict"] == FAIL for j in wallet):
        rec.append("한 지갑으로 합칠 때 lighter_crash 와 b2 는 하나만 (같은 베팅 두 번). 따로 관찰하는 지금 장부는 그대로.")
    if any(j["judge"] == "극단값 이론가" and j["verdict"] != PASS for j in wallet):
        rec.append("한 지갑 총비중 0.6 은 20년에 한 번 이벤트가 정지선 근처: 합칠 때 총 0.4 이하 또는 낙폭 감속 규칙.")
    sz = pf["sizing"]
    if sz.get("낙폭 감속 0.2 (10%·20%)", {}).get("p_kill_5y", 1) < sz.get("고정 0.2", {}).get("p_kill_5y", 0):
        rec.append("사이징은 낙폭 감속 (10% 에서 절반, 20% 에서 4분의 1): 정지 확률을 낮추고 수익은 조금 덜. 켈리 분할·변동성 목표는 정지 확률이 커서 쓰지 않음.")
    for b, js in books.items():
        f = [j["judge"] for j in js if j["verdict"] == FAIL]
        if f: rec.append(f"{b}: 탈락 {', '.join(f)} → 실거래 전환 근거로 쓰지 말고 관찰만.")
    for h, kn in knob.items():
        if kn["one_knob_keeps"] is not None and kn["one_knob_keeps"] >= 0.7:
            rec.append(f"{h} 규칙: k 를 없앤 한 손잡이 규칙이 엣지 {kn['one_knob_keeps']:.0%} 유지 → 다음 사전 등록 후보 (손잡이 하나 = 과적합 여지 작음).")
    return rec


def run(sw: str = SW, knob: dict | None = None) -> dict:
    mc = json.load(open(f"{sw}/state/lab/montecarlo.json")); pf = json.load(open(f"{sw}/state/lab/crash_portfolio.json"))
    knob = knob_study(sw) if knob is None else knob
    kmap = {"lighter_crash": knob.get("1h"), "lighter_crash_b2": None, "lighter_crash4h": knob.get("4h")}
    books = {b: judges_book(b, mc["books"][b], pf["evidence"][b], kmap.get(b)) for b in mc["books"]}
    wallet = judges_wallet(pf)
    tally = lambda js: {v: sum(j["verdict"] == v for j in js) for v in (PASS, WARN, FAIL)}
    res = dict(at=time.time(), books=books, wallet=wallet, tally={b: tally(js) for b, js in books.items()} | {"wallet": tally(wallet)},
               knob=knob, recommend=recommend(books, wallet, pf, knob), research_only=True)
    p = f"{sw}/{OUT}"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "crash_review", dict(tally=res["tally"], recommend=res["recommend"],
                                                     verdicts={b: {j["judge"]: j["verdict"] for j in js} for b, js in (books | {"wallet": wallet}).items()}))
    except Exception:
        pass
    return res


if __name__ == "__main__":
    r = run()
    for b, js in (r["books"] | {"wallet": r["wallet"]}).items():
        print(f"== {b} {r['tally'][b]}")
        for j in js: print(f"  {j['verdict']} {j['judge']}: {j['why']}")
    print("knob 1h", {k: v for k, v in r["knob"]["1h"].items() if k != "grid"}); print("knob 4h", {k: v for k, v in r["knob"]["4h"].items() if k != "grid"})
    for x in r["recommend"]: print("→", x)
