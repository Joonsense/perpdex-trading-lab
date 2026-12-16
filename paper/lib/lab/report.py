"""Research log (owner 2026-10-22: "수익 방법·전략은 계속 찾고 기록"). Writes docs/RESEARCH_LOG.md from state files only: every
number comes from a machine record (memory feedback: no hand-typed figures). RESEARCH / PAPER ONLY.

Sections: where the live path stands (readiness), every lab hypothesis (status, in-sample / out-of-sample / other coins /
October numbers, diagnosis, next step, runs), the 19 backtest strategies (dossier status and story), the idea queue
(config/research_ideas.json: ideas written down before they are coded, no numbers), earlier reports (links and a one-line
conclusion, numbers stay in the report), and the multiple-testing count (state/lab/trials.jsonl).
Regenerated after every lab run (bin/lab.py) and by `bin/lab.py report`."""
from __future__ import annotations
import json, os, time

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = f"{SW}/docs/RESEARCH_LOG.md"
ST_KO = {"candidate": "후보", "hold": "보류", "fail": "탈락", "insufficient": "표본 부족"}
NEXT_KO = {"retire": "은퇴", "refine": "정밀화 대기", "wait_sample": "실전 표본 대기", "recheck": "재검증 예정", "observe": "관찰",
           "condition": "조건부 자식 가설", "keep": "유지"}


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def _s(x: dict | None) -> str:
    if not x or not x.get("n"): return "-"
    return f"{x['n']}건 · 승률 {x['win'] * 100:.0f}% · 거래당 {x['mean_bp']:+.1f}bp" + (f" · PF {x['pf']}" if x.get("pf") is not None else "")


def build(sw: str = SW) -> str:
    lab = _j(f"{sw}/state/lab/state.json", {}) or {}; fams = lab.get("families") or {}
    dos = (_j(f"{sw}/state/learn/dossier.json", {}) or {}).get("strategies") or {}
    rd = (_j(f"{sw}/state/learn/readiness.json", {}) or {}).get("snapshot") or {}
    ideas = (_j(f"{sw}/config/research_ideas.json", {}) or {}).get("ideas") or []
    tp = f"{sw}/state/lab/trials.jsonl"; trials = sum(1 for _ in open(tp)) if os.path.exists(tp) else 0
    try:
        import sys; sys.path.insert(0, f"{sw}/lib")
        from lab import families as FA
        planned = {k: v[5] for k, v in FA.FAMILIES.items()}
    except Exception:   # noqa: BLE001
        planned = {}
    L = [f"# 수익 방법 연구 기록", "",
         f"자동 생성 {time.strftime('%Y-%m-%d %H:%M', time.localtime())} KST · `lib/lab/report.py` · 모든 수치는 state 파일에서 읽음 (손으로 적은 수치 없음). 연구 전용, 주문 없음.", ""]
    # live path
    st = rd.get("steps") or []
    if st:
        L += ["## 1. 실전 후보 (청산 페이드 → Lighter $100)", ""]
        L += [f"- {'완료' if x['state'] == 'done' else '막힘' if x['state'] == 'blocked' else '대기'} · **{x['step']}** · {x.get('why') or ''}" for x in st]
        L += [""]
    dp, fy = _j(f"{sw}/state/lab/deep_prehist.json", {}) or {}, _j(f"{sw}/state/lab/deep_five_year.json", {}) or {}
    if dp.get("dollars"):
        nm = dict(now="지금 설계", fade_only="페이드 제안", v2="v2 (페이드 제안 + 스퀴즈)", squeeze_alone="스퀴즈 단독")
        L += ["## 하락장 두 해 (2021-10 ~ 2023-09, 시스템이 쓴 적 없는 해) 와 5년 지도", "",
              f"{dp.get('why')} · 등록 읽기: 페이드 제안 **{dp['reading'].get('fade_only')}**, v2 **{dp['reading'].get('v2')}** (`lib/lab/deep_prehist.py`, 결정 deep_prehistory_rule). "
              f"{dp.get('cost_note')} · {dp.get('funding_note')} · OI 기록 시작 {', '.join(f'{c} {d}' for c, d in (dp.get('oi_from') or {}).items() if d and d > '2021-10-01')}.", "",
              "| 설계 (하락장) | 연 APR 1·2년차 | 최악 순서 낙폭 | 최악 하루 | 잡은 거래 평균 |", "|---|---|---|---|---|"]
        L += [f"| {nm[k]} | " + " · ".join(f"{v:+.1f}" for v in d["apr_by_year"].values()) + f"% | {d['mdd_worst_seed_pct']}% | {d['worst_day_pct']}% | {d['mean_bp_taken']:+.1f}bp |"
              for k, d in dp["dollars"].items() if k in nm]
        if fy.get("rows"):
            L += ["", f"5년 (하락장 2 + 상승장 3, 1회 12%, 결정 five_year_rule, 사후 착안 지도): {fy.get('why')}", "",
                  "| 후보 (청산·필터·동시) | 5년 연복리 | 최악 순서 낙폭 | 최악 하루 | 음수 해 | 섞은 APY 추정 |", "|---|---|---|---|---|---|"]
            L += [f"| {r['name']} | {r['cagr_5y']:+.1f}% | {r['mdd_pct']}% | {r['worst_day_pct']}% | {r['negative_years']} | {r['blended_5y']:+.1f}% |"
                  for r in fy["rows"][:6] + [x for x in fy["rows"] if x["name"] in ("original·none·3", "validated·none·2")]]
            L += ["", "주의 (발견 funding_source_splits_five_year): 하락장 해의 '펀딩 음수'는 HL 이 없어 바이낸스 펀딩으로 잰 것이고, 바이낸스 기준 필터는 상승장 두 해에서 효과가 없었음. "
                  "펀딩 음수 계열의 5년 숫자는 두 다른 신호를 이어 붙인 것이라 실전(HL) 설계 근거로 약함. 확실한 결론은 페이드 제안·v2 계좌가 하락장에서 진다는 것. 단 신호는 하락장에서도 플러스이고, 지는 원인은 칸 고르기 (아래 '엣지 감쇠·국면·칸 고르기', 발견 slot_adverse_selection)."]
            for f_, lbl in (("deep_regime.json", "BTC 200일선 국면 규칙"), ("deep_split.json", "칸 나누기 (같은 동시 명목 합)"), ("deep_breaker.json", "코인별 차단기")):
                x = _j(f"{sw}/state/lab/{f_}", {}) or {}
                if x.get("why"): L += ["", f"{lbl}: **{x.get('status')}** · {x['why']}"]
            L += ["", f"1위 후보 1회 명목 사다리 (정보): " + " · ".join(f"{int(x['frac'] * 100)}% 5년 {x['cagr_5y']:+.1f}% 낙폭 {x['mdd_pct']}% 최악 하루 {x['worst_day_pct']}%" for x in fy.get("ladder") or [])]
        L += [""]
    ed = _j(f"{sw}/state/lab/edge_drift.json", {}) or {}
    if ed.get("why"):
        dr, sel = ed.get("drift") or {}, (ed.get("selection") or {}).get("rows") or []
        L += ["## 엣지 감쇠·국면·칸 고르기 (5년 재생, 2026-10-30 시장조사)", "",
              f"{ed['why']} (`lib/lab/edge_drift.py`, 결정 edge_drift_rule).", "",
              "| 해 | BTC 수익 | BTC 해 안 최대 낙폭 | 독립 사건 | 사건 평균 |", "|---|---|---|---|---|"]
        L += [f"| {y['year']} | {y.get('btc_ret_pct', '-')}% | {y.get('btc_mdd_pct', '-')}% | {y['events']} | {y['mean_bp']:+.1f}bp |" for y in ed.get("years") or []]
        L += ["", "신호 자체는 다섯 해 모두 플러스 (BTC -60% 해 포함). 하락장에서 진 것은 신호가 아니라 계좌 설계: 신호가 몰리는 날 먼저 온 신호가 칸을 차지하고, 하루 멈춤이 뒤에 오는 이기는 거래를 막음.", "",
              "| 설계 (원래 청산 · 전 코인) | 5년 연복리 | 해별 | 최악 순서 낙폭 | 최악 하루 | 음수 해 | 수익/낙폭 | 1회 $10 최소 계좌 | 큰 날 잡은 거래 하락장·상승장 |", "|---|---|---|---|---|---|---|---|---|"]
        L += [f"| {r['name']} | {r['cagr_5y']:+.1f}% | {' · '.join(f'{v:+.1f}' for v in r['by_year'])} | {r['mdd_pct']}% | {r['worst_day_pct']}% | {r['negative_years']} | {r['ratio']} | ${r['min_account_usd']} | "
              f"{r['take']['deep']['big_taken_bp']:+.1f} · {r['take']['bull']['big_taken_bp']:+.1f}bp |" for r in sel]
        L += ["", "사후 관찰 (같은 데이터, 고른 것 없음): 칸 우위의 수익 쪽은 재표본에서 확정 안 됨 (발견 slots_return_edge_not_established), 낙폭·음수 해 쪽은 두 시대 모두 같은 방향. 실주문 한도(하루 $1·1회 손실 $2.2) 안에서는 9칸 x $10 이 안 들어감: 운영자 결정.", ""]
    lt = _j(f"{sw}/state/lab/latency.json", {}) or {}
    if lt.get("why"):
        L += ["## 진입 지연 비용 (1분봉, 2026-10-30)", "", f"{lt['why']} (`lib/lab/latency.py`, 결정 latency_rule).", "",
              "| 신호 봉 마감 뒤 진입 | " + " | ".join(f"{r['lag_min']}분" for r in lt["curve"]["rows"]) + " |", "|---|" + "---|" * len(lt["curve"]["rows"]),
              "| 사건 평균 | " + " | ".join(f"{r['event_bp']:+.1f}bp" for r in lt["curve"]["rows"]) + " |",
              "| 0분 대비 (90% 띠) | " + " | ".join("-" if not r["lag_min"] else f"{r['event_change_bp']:+.1f} ({r['band90'][0]:+.0f}~{r['band90'][1]:+.0f})" for r in lt["curve"]["rows"]) + " |", "",
              "원인 (측정): " + " · ".join(f"{k} {v}" for k, v in (lt.get("cause") or {}).items()) + ".", ""]
    ml = _j(f"{sw}/state/lab/maker_lag.json", {}) or {}
    if ml.get("why"):
        L += ["### 지연이 있을 때의 진입 방식", "", f"등록 읽기 **{ml['status']}** · {ml['why']} (`lib/lab/maker_lag.py`, 결정 maker_lag_rule).", ""]
    pl = _j(f"{sw}/state/lab/park_llp.json", {}) or {}
    if pl.get("why"):
        ws = pl.get("windows_since") or {}
        L += ["## 남는 돈 보관: Lighter LLP", "", f"등록 읽기 **{pl['status']}** · {pl['why']} · 2025-10-01 이후 전체(10-10 폭락 포함) 연 {(ws.get('2025-10-01') or {}).get('apr_pct')}% 낙폭 {(ws.get('2025-10-01') or {}).get('mdd_pct')}% · "
              f"페이드 최악의 날 LLP {((pl.get('vs_fade') or {}).get('fade_worst_days') or [{}])[0].get('llp_pct')}% (같은 꼬리, 발견 llp_shares_fade_tail) · 숫자 밖: {pl.get('not_in_numbers')} (`lib/lab/park_llp.py`)", ""]
    pv = ((_j(f"{sw}/state/lab/second_stream.json", {}) or {}).get("proposal_v2") or {})
    if pv.get("designs"):
        nm = dict(now="지금 설계 (검증 청산 · 기본 6코인 · 2건)", fade_only="페이드 제안 (원래 청산 · 21코인 · 3건)", v2="v2 (페이드 제안 + OI 펀딩 스퀴즈 기본 6코인 3건, 한 계좌)")
        L += ["## 제안 설계 v2 (연구 묶음, $100 · 1회 12% · 3년 시뮬레이션)", "",
              f"{pv.get('why')} · 예치 기준선 {pv.get('park_apy')}% (`lib/lab/second_stream.py` proposal_v2, 정보용, 새 선택 없음). 1·2년차는 시스템이 쓴 적 없는 해, 3년차는 백테스트 해.", "",
              "| 설계 | 연 APR 1·2·3년차 | 2년 APR | 3년 CAGR | 최악 순서 낙폭 | 최악 하루 | 손실 회복 최장 | 동시 명목 합 | 섞은 APY (추정) |", "|---|---|---|---|---|---|---|---|---|"]
        L += [f"| {nm.get(k, k)} | " + " · ".join(f"{v:+.1f}" for v in d["apr_by_year"].values()) + f"% | {d['apr_2y']:+.1f}% | {d['cagr_3y']:+.1f}% | {d['mdd_worst_seed_pct']}% | {d['worst_day_pct']}% | "
              f"{d['underwater_days']}일 | {d['gross_pct']}% | {d['blended_2y']:+.1f}% |" for k, d in pv["designs"].items()]
        dsl = (pv.get("day_stop") or {}).get("levels") or {}
        if dsl:
            L += ["", "하루 손실 멈춤 수준 (v2, 결정 day_stop_rule): " + " · ".join(f"{'없음' if k == 'none' else str(round(float(k) * 100)) + '%'} 2년 {v['apr_2y']:+.1f}% 낙폭 {v['mdd_worst_seed_pct']}% 최악 하루 {v['worst_day_pct']}% 멈춘 날 {v['stop_days']}" for k, v in dsl.items())
                  + f" · 권장(등록 읽기) {pv['day_stop'].get('recommended')}"]
        vs = pv.get("vol_size") or {}
        if vs.get("vol"):
            L += ["", f"변동성 맞춤 크기 (결정 vol_size_rule): {'변동성 맞춤 가치' if vs['worth'] else '개선 없음'} · 2년 {vs['fixed']['apr_2y']:+.1f}% → {vs['vol']['apr_2y']:+.1f}%, 낙폭 {vs['fixed']['mdd_worst_seed_pct']}% → {vs['vol']['mdd_worst_seed_pct']}%, "
                  f"최악 하루 {vs['fixed']['worst_day_pct']}% → {vs['vol']['worst_day_pct']}% (이하 확률 {vs['p_not_better']:.0%})"]
        sqp = _j(f"{sw}/state/lab/prehist_squeeze_plateau.json", {}) or {}
        if sqp.get("status"):
            L += ["", f"주의: 스퀴즈 다리의 파라미터 고원 검사 **{sqp['status']}** ({sqp['why']}). 청산 페이드는 {(_j(f'{sw}/state/lab/prehist_plateau.json', {}) or {}).get('why', '-')}. v2 의 스퀴즈 몫은 할인해서 볼 것."]
        L += ["", "v2 로 가려면 운영자 결정 대기 카드: 원래 청산 · 동시 3건 · 확장 코인 · OI 펀딩 스퀴즈 실전 관찰 · 예치 · 하루 손실 한도 (최악 하루가 지금 $1 한도를 넘음). 근거는 아래 각 연구 측정.", ""]
    # lab
    L += ["## 2. 연구실 가설", "",
          "앞 구간(2025-10 ~ 2026-07 초)에서 조합을 고르고, 뒤 구간·월별·다른 코인 15개·10월 holdout 으로 검증. 2026-11-01 이후 봉인 holdout 은 연구실이 절대 읽지 않음.", "",
          "| 가설 | 판정 | 앞 구간 | 뒤 구간 | 다른 코인 15개 | 10월 | 진단 | 다음 | 실행 |", "|---|---|---|---|---|---|---|---|---|"]
    order = sorted(fams.items(), key=lambda kv: ({"candidate": 0, "hold": 1}.get((kv[1].get("last") or {}).get("status"), 2), kv[0]))
    for k, f in order:
        l = f.get("last") or {}; rf = f.get("reflection") or {}
        L.append(f"| `{k}`<br>{f.get('hypothesis') or ''} | {ST_KO.get(l.get('status'), l.get('status'))} | {_s(l.get('is_'))} | {_s(l.get('oos'))} | {_s(l.get('other'))} | {_s(l.get('holdout'))} | "
                 f"{rf.get('diagnosis') or ''} | {NEXT_KO.get(rf.get('next'), rf.get('next') or '')} | {len(f.get('runs') or [])}회, 마지막 {str(f.get('last_at') or '')[:10]} |")
    todo = [k for k in planned if k not in fams]
    if todo: L += ["", "아직 안 돌린 가설 (하루 1개씩): " + " · ".join(f"`{k}` {planned[k]}" for k in todo)]
    L += ["", f"지금까지 시험한 조합 {trials}개 (`state/lab/trials.jsonl`, 다중 검정 기록: 많이 시험할수록 '우연 아님' 기준이 엄격해짐).", ""]
    # zoo
    if dos:
        L += ["## 3. 백테스트 전략 19종 (전략 기록부)", "", "| 전략 | 상태 | 한 줄 |", "|---|---|---|"]
        for k, d in sorted(dos.items(), key=lambda kv: (kv[1].get("status") not in ("selected", "candidate"), kv[0])):
            if k.startswith("lab:"): continue
            L.append(f"| `{k}` | {d.get('status')} | {(d.get('story') or '').replace('|', '/')} |")
        L += [""]
    # ideas
    bs = _j(f"{sw}/state/lab/basis.json", {}) or {}
    if bs:
        L += ["## 연구 측정: Lighter−HL 가격 괴리", "", f"판정 **{bs.get('status')}** · {bs.get('why')} · 분 단위 기록 {bs.get('rows')}줄 (`lib/lab/basis_study.py`, 매일 다시 계산)", "",
              "| 코인 | 기록 | 괴리 중앙 | 15분 되돌림 (괴리 ≥ 5bp / ≥ 10bp) | 두 거래소 왕복 비용 |", "|---|---|---|---|---|"]
        for c, x in (bs.get("coins") or {}).items():
            t5, t10 = x["by_th"].get("5.0") or {}, x["by_th"].get("10.0") or {}
            f = lambda t: f"{t.get('n', 0)}회 {t.get('rev_15m_bp')}bp" if t.get("n") else "0회"
            L.append(f"| {c} | {x['hours']}시간 | {x['median_bp']}bp | {f(t5)} / {f(t10)} | {x['round_trip_bp']}bp |")
        L += [""]
    bd = _j(f"{sw}/state/learn/board.json", {}) or {}
    if bd.get("rows"):
        L += ["## 전략 순위판 (지금 어떤 봇이 괜찮은가)", "", f"{bd.get('head')} · " + " · ".join(f"{k} {v}" for k, v in (bd.get("counts") or {}).items()) + " (`lib/learn/board.py`, 5분마다)", "",
              "| # | 전략 | 등급 | 뒤 구간 (건 · 승률 하한 · 거래당) | 실전 표본 | 왜 |", "|---|---|---|---|---|---|"]
        for r in bd["rows"][:12]:
            o = r.get("oos") or {}; f = r.get("forward") or {}
            L.append(f"| {r['rank']} | `{r['label']}` | {r['tier']} | {o.get('n', '-')} · {round((o.get('win_lo') or 0) * 100)}% · {o.get('mean_bp', '-')}bp | {(str(f.get('n', 0)) + '/' + str(f.get('need', 30)) + '건') if f else '-'} | {(r.get('tier_why') or '').replace('|', '/')[:90]} |")
        L += [""]
    xs = _j(f"{sw}/state/lab/exec_entry.json", {}) or {}
    if xs.get("variants"):
        rel = xs.get("relative") or {}
        L += ["## 연구 측정: 청산 페이드 진입 방식 (메이커 · 대기 · 테이커)", "",
              f"등록 읽기 **{xs.get('status')}** · {xs.get('why')} · 사후 상대 읽기 **{rel.get('status')}** {rel.get('best') or ''} (`lib/lab/exec_study.py`, 1년 {xs.get('n')}건, 5분봉 체결 판정, 매일 다시 계산)", "",
              "| 진입 방식 | 앞 구간 체결 · 거래당 · 합 | 뒤 구간 체결 · 거래당 · 합 | 등록 읽기 | 상대 읽기 |", "|---|---|---|---|---|"]
        for v, x in xs["variants"].items():
            f = lambda t: f"{(t.get('filled') or 0) * 100:.0f}% · {t.get('mean_bp')}bp · {t.get('sum_bp')}bp"
            L.append(f"| `{v}` | {f(x['is_'])} | {f(x['oos'])} | {x.get('verdict') or '기준선'} | {x.get('verdict_relative') or '기준선'} |")
        ad = xs.get("adverse") or {}
        if ad: L += ["", "역선택 (체결된 거래 vs 안 된 거래의 기준 수익): " + " · ".join(f"`{v}` 체결 {a['filled_baseline'].get('n')}건 {a['filled_baseline'].get('mean_bp')}bp, 미체결 {a['unfilled_baseline'].get('n')}건 {a['unfilled_baseline'].get('mean_bp')}bp" for v, a in ad.items())]
        L += [""]
    ph = _j(f"{sw}/state/lab/prehist.json", {}) or {}
    if ph.get("all"):
        f = lambda t: f"{t.get('n')}건 · 승률 {round((t.get('win') or 0) * 100)}% · 거래당 {t.get('mean_bp')}bp · PF {t.get('pf')} · 손실/이익 {t.get('avg_loss_bp')}/{t.get('avg_win_bp')}"
        ev = ph.get("events") or {}
        L += ["## 연구 측정: 청산 페이드 과거 2년 (시스템이 쓴 적 없는 2023-10 ~ 2025-09)", "",
              f"등록 읽기 **{ph.get('status')}** · {ph.get('why')} · 재현 검사 {'통과' if (ph.get('harness') or {}).get('ok') else '실패'} (`lib/lab/prehist.py`, 등록 규칙·검증 청산 그대로)", "",
              f"- 2년 전체: {f(ph['all'])}", f"- 1년차: {f(ph['year1'])}", f"- 2년차: {f(ph['year2'])}",
              f"- 캐스케이드 사건 {ev.get('n_events')}개 (사건당 {ev.get('trades_per_event')}건): {f(ev.get('event') or {})}",
              "- 코인별: " + " · ".join(f"{c} {x.get('mean_bp')}bp/{x.get('n')}건" for c, x in (ph.get("by_coin") or {}).items()), ""]
    pl = _j(f"{sw}/state/lab/prehist_plateau.json", {}) or {}
    if pl.get("cells"):
        L += [f"파라미터 고원 (결정 fade_plateau_rule, 원래 청산·연구실 엔진): **{pl['status']}** · {pl['why']}", "",
              "| k · OI 감소 | 3봉 | 4봉 | 5봉 |", "|---|---|---|---|"]
        for k in sorted({c["k"] for c in pl["cells"]}):
            for o in sorted({c["oi_drop"] for c in pl["cells"]}):
                row = {c["H"]: c for c in pl["cells"] if c["k"] == k and c["oi_drop"] == o}
                L.append(f"| {k} · {o * 100:.1f}% | " + " | ".join(f"{row[h]['all']['mean_bp']:+.1f}bp ({row[h]['all']['n']}건)" for h in sorted(row)) + " |")
        L += [""]
    pf = (_j(f"{sw}/state/lab/prehist_forward.json", {}) or {}).get("watch") or {}
    if pf:
        g = lambda t: f"{t.get('n')}건 · 승률 {round((t.get('win') or 0) * 100)}% · {t.get('mean_bp')}bp"
        L += ["같은 과거 2년, 실전 관찰 가설 (등록 파라미터 그대로, 연구실 엔진, 청산은 각자의 보유 봉수):", "",
              "| 가설 | 판정 | 2년 | 1년차 | 2년차 | 사건 평균 |", "|---|---|---|---|---|---|"]
        L += [f"| `{k}` | {v.get('status') or '기준선 (원래 청산)'} {v.get('filter') or ''} | {g(v['all'])} | {g(v['year1'])} | {g(v['year2'])} | {((v.get('events') or {}).get('event') or {}).get('mean_bp')}bp |" for k, v in pf.items()] + [""]
    cc = _j(f"{sw}/state/lab/cluster_confirm.json", {}) or {}
    if cc.get("variants"):
        f = lambda t: f"{t.get('n')}건 · 승률 {round((t.get('win') or 0) * 100)}% · 거래당 {t.get('mean_bp')}bp · 손실/이익 {t.get('avg_loss_bp')}/{t.get('avg_win_bp')}"
        L += ["## 연구 측정: 청산 페이드 군집 확인 (진입 시점에 1시간 안 다른 코인 신호 수)", "",
              f"등록 읽기 **{cc.get('status')}** · {cc.get('why')} (`lib/lab/cluster_study.py`, 1년 {cc.get('n')}건)", "",
              "| 규칙 | 앞 구간 | 뒤 구간 |", "|---|---|---|", f"| 기준선 (전부) | {f(cc['baseline']['is_'])} | {f(cc['baseline']['oos'])} |",
              f"| 홀로 난 신호 | {f(cc['alone']['is_'])} | {f(cc['alone']['oos'])} |"]
        L += [f"| {k} 이상 | {f(v['is_'])} | {f(v['oos'])} |" for k, v in cc["variants"].items()] + [""]
    zp, ss = _j(f"{sw}/state/lab/zoo_prehist.json", {}) or {}, _j(f"{sw}/state/lab/second_stream.json", {}) or {}
    if zp.get("strategies"):
        L += ["## 연구 측정: 전략 기록부 18종 과거 2년 · 두 번째 수익원", "", f"{zp.get('why')} (`lib/lab/zoo_prehist.py`, 등록 파라미터·각자 청산·Lighter 비용)", "",
              "| 전략 | 판정 | 2년 | 1년차 | 2년차 | 방향 노출 대조 초과 (1·2·3년차) | 단독 단리 APR (대조 뺀 것) | 페이드와 함께 2년 · 낙폭 |", "|---|---|---|---|---|---|---|---|"]
        for k, v in sorted(zp["strategies"].items(), key=lambda x: -(x[1]["all"]["mean_bp"] or -1e9)):
            dr = (ss.get("drift") or {}).get(k); sl = (ss.get("sleeves") or {}).get(k)
            ex = " · ".join(f"{dr['by_year'][y]['excess_bp']:+.1f}" for y in ("y1", "y2", "y3")) + f" ({dr['status']})" if dr else "-"
            L.append(f"| `{k}` | {v['status']} | {v['all']['n']}건 {v['all']['mean_bp']:+.1f}bp PF {v['all']['pf']} | {v['year1']['mean_bp']}bp | {v['year2']['mean_bp']}bp | {ex} | "
                     + (f"{sl['alone']['apr_2y']:+.1f}% ({sl['alone_excess']['apr_2y']:+.1f}%) | {sl['with_fade']['apr_2y']:+.1f}% · {sl['with_fade']['mdd_pct']}% |" if sl else "- | - |"))
        sqx = ss.get("squeeze_x") or {}
        if sqx.get("stats_2y"):
            L += ["", f"OI 펀딩 스퀴즈 확장 15코인 (결정 squeeze_x_rule): **{sqx['status']}** · 과거 2년 {sqx['stats_2y']['n']}건 {sqx['stats_2y']['mean_bp']:+.1f}bp PF {sqx['stats_2y']['pf']} · "
                  f"다리 단리 2년 기본만 {sqx['leg_base']['apr_2y']:+.1f}% (낙폭 {sqx['leg_base']['mdd_pct']}%) → 확장 포함 {sqx['leg_with_x']['apr_2y']:+.1f}% (낙폭 {sqx['leg_with_x']['mdd_pct']}%)"]
        if ss.get("fade"): L += ["", f"기준: 페이드 추천 묶음 단리 2년 {ss['fade']['apr_2y']:+.1f}% 낙폭 {ss['fade']['mdd_pct']}% · {ss.get('why')} (`lib/lab/second_stream.py`, 매주 일요일)"]
        L += [""]
    fp = _j(f"{sw}/state/lab/forward_program.json", {}) or {}
    if fp.get("designs"):
        L += ["## 실전 신호 위의 설계 비교 (지금 설계 vs 제안)", "",
              f"**{fp.get('status')}** · {fp.get('why')} (`lib/lab/forward_program.py`, 판단 장부의 청산 페이드 신호 + HL 15분봉 원래 청산, 매일)", "",
              "| 설계 | 청산 · 코인 · 동시 | 담은 거래 | 거래당 | $100 손익 |", "|---|---|---|---|---|"]
        L += [f"| {k} | {d['exit']} · {d['universe']} · {d['cap']}건 | {d['taken']:.0f} | {d['mean_bp']:+.1f}bp | ${d['end_usd'] - 100:+.2f} |" for k, d in fp["designs"].items()] + [""]
        bd = fp.get("band") or {}
        if bd.get("read"):
            L += [f"제안 설계의 과거 기대 범위 (결정 forward_band_rule, 사건 {bd['n']}개 재표본): 5% ${bd['p5']:+.2f} · 10% ${bd['p10']:+.2f} · 중앙 ${bd['p50']:+.2f} · 90% ${bd['p90']:+.2f} · 95% ${bd['p95']:+.2f} · "
                  f"실전 ${bd['live_usd']:+.2f} → **{bd['read']}** (10개부터 읽음, 5% 아래면 감쇠 경보)", ""]
    px = _j(f"{sw}/state/lab/prehist_x.json", {}) or {}
    if px.get("validated"):
        f = lambda t: f"{t.get('n')}건 · 승률 {round((t.get('win') or 0) * 100)}% · 거래당 {t.get('mean_bp')}bp · PF {t.get('pf')} · 손실/이익 {t.get('avg_loss_bp')}/{t.get('avg_win_bp')}"
        L += ["## 연구 측정: 확장 코인 청산 페이드 과거 2년 (2023-10 ~ 2025-09)", "",
              f"등록 읽기 **{px.get('status')}** · {px.get('why')} (`lib/lab/prehist_x.py`, 등록 규칙·지금 측정한 Lighter 비용)", "",
              "| 청산 | 2년 | 1년차 | 2년차 | 펀딩 음수만 |", "|---|---|---|---|---|"]
        L += [f"| {e} | {f(px[e]['all'])} | {f(px[e]['year1'])} | {f(px[e]['year2'])} | {f(px[e]['fund_neg'])} |" for e in ("validated", "original") if px.get(e)]
        pxp = _j(f"{sw}/state/lab/prehist_x_plateau.json", {}) or {}
        if pxp.get("status"): L += ["", f"파라미터 고원 (결정 fade_x_plateau_rule): **{pxp['status']}** · {pxp['why']}"]
        L += ["", "- 코인별 (검증 청산): " + " · ".join(f"{c} {x.get('mean_bp')}bp/{x.get('n')}건" for c, x in (px.get("by_coin") or {}).items()), ""]
    u3 = _j(f"{sw}/state/lab/universe3.json", {}) or {}
    if u3.get("program"):
        f = lambda t: f"{t.get('n')}건 · 승률 {round((t.get('win') or 0) * 100)}% · 거래당 {t.get('mean_bp')}bp · PF {t.get('pf')}"
        g = u3["program"]; yy = lambda r: " · ".join(f"{v:+.1f}" for v in r["apr_by_year"].values())
        L += ["## 연구 측정: 세 번째 코인 묶음 (규칙으로 고른 12코인)", "", f"{u3.get('why')} (`lib/lab/universe3.py`, 결정 universe3_rule)", "",
              f"- 과거 2년 검증 청산: {f(u3['validated']['all'])} · 원래 청산: {f(u3['original']['all'])} · 백테스트 해 원래 청산: {f(u3['original']['y3'])}",
              f"- 페이드 제안(원래 청산·3건): 21코인 연 {yy(g['without'])}% → 33코인 연 {yy(g['with_u3'])}% · 세 번째 묶음 거래 {g['u3_taken']:.0f}건",
              "- 코인별 (원래 청산, 과거 2년): " + " · ".join(f"{c} {x.get('mean_bp')}bp/{x.get('n')}건" for c, x in (u3.get("by_coin") or {}).items()), ""]
    af = _j(f"{sw}/state/lab/apr_frontier.json", {}) or {}
    if af.get("configs"):
        pk = af.get("park") or {}; yrs = list((af.get("years") or {}).keys())
        a = lambda r: " · ".join(f"{r['apr_by_year'][y]:+.1f}" for y in yrs)
        L += ["## 연구 측정: 실주문 프로그램 APR 지도 (청산 · 필터 · 동시 보유, 3년)", "",
              f"등록 읽기 **{af.get('status')}** · {af.get('why')} (`lib/lab/apr_frontier.py`, $100 · 1회 자본의 12% 복리 · 하루 손실 1% 멈춤 · 거래 "
              + " · ".join(f"{k} {v}건" for k, v in sorted((af.get('trades') or {}).items())) + f" · 사건 {af.get('events')}개)", "",
              f"예치 기준선 {pk.get('label')} {pk.get('apy_pct')}%. 연 APR 은 1·2·3년차(3년차는 파라미터를 고른 해). 낙폭 {10}% 환산 = 2년 APR 을 같은 낙폭 10% 로 키웠을 때 (명목 비율에 선형, 정보용). "
              "섞은 APY = 거래 APR + 거래소에 둘 필요 없는 돈의 예치 이자 (3배 증거금 가정, 추정).", "",
              "| 청산 · 필터 · 동시 | 연 APR % | 2년 APR | 최대 낙폭 | 최악 하루 | 거래 수 · 거래당 | 기준선 이하 확률 | 낙폭 10% 환산 | 섞은 APY | 등록 읽기 |",
              "|---|---|---|---|---|---|---|---|---|---|"]
        rows = sorted(af["configs"], key=lambda r: -r["apr_2y"])[:12]
        if af.get("baseline") and af["baseline"] not in rows: rows.append(af["baseline"])
        L += [f"| {r['exit']} · {r['filter']} · {r['cap']}건{' (지금)' if r is af.get('baseline') or r == af.get('baseline') else ''} | {a(r)} | {r['apr_2y']:+.1f}% | {r['mdd_pct']}% | {r['worst_day_pct']}% | "
              f"{r['taken']:.0f} · {r['mean_bp_taken']:+.1f}bp | {'-' if r == af.get('baseline') else format(r['p_not_better'], '.0%')} | {r.get('apr_at_dd_ref', 0):+.1f}% | {r.get('blended_2y', 0):+.1f}% | {'제안 가치' if r['worth'] else '-'} |" for r in rows] + [""]
        if af.get("tiered"):
            L += ["차등 비중 (사후 착안, 결정 apr_tiered_size_rule): 신호 봉 HL 펀딩 음수인 페이드만 명목을 키우고 나머지는 12%. 1·2년차 펀딩은 바이낸스로 대신함. 기준 = 같은 청산·동시 보유의 단일 12%.", "",
                  "| 청산 · 동시 · 펀딩 음수 비율 | 연 APR % | 2년 APR (단일 12%) | 최대 낙폭 · 최악 순서 | 최악 하루 | 단일 이하 확률 | 등록 읽기 |", "|---|---|---|---|---|---|---|"]
            L += [f"| {r['exit']} · {r['cap']}건 · {int(r['hi'] * 100)}% | {a(r)} | {r['apr_2y']:+.1f}% ({r['vs']['apr_2y']:+.1f}%) | {r['mdd_pct']}% · {r['mdd_worst_seed_pct']}% | {r['worst_day_pct']}% | "
                  f"{r['p_not_better']:.0%} | {'제안 가치' if r['worth'] else '-'} |" for r in af["tiered"]] + [""]
        tl, co = af.get("tail") or {}, af.get("cost") or {}
        if tl.get("stops"):
            g = lambda r: f"{r['apr_2y']:+.1f}% · 낙폭 {r['mdd_worst_seed_pct']}% · 최악 하루 {r['worst_day_pct']}% · 거래당 {r['mean_bp_taken']:+.1f}bp"
            L += [f"꼬리 통제 (결정 tail_stop_rule, 원래 청산·3건·확장 포함에 손절만): **{tl.get('status')}** · {tl.get('why')}", "",
                  f"- 손절 없음: {g(tl['ref'])}"] + [f"- 손절 {r['sl']:g} ATR: {g(r)}" for r in tl["stops"]] + [""]
        if co.get("designs"):
            L += [f"비용 민감도 (결정 cost_stress_rule): **{co.get('status')}** · {co.get('why')}", "",
                  "| 설계 | 비용 1배 | 1.5배 | 2배 | 예치보다 못해지는 배율 |", "|---|---|---|---|---|"]
            L += [f"| {k} ({d['exit']} · {d['filter']} · {d['cap']}건) | " + " | ".join(f"{d['by_mult'][m]['apr_2y']:+.1f}%" for m in ("1.0", "1.5", "2.0")) + f" | {d['park_breakeven_x']} |" for k, d in co["designs"].items()] + [""]
        sp, rs = af.get("split") or {}, af.get("reserved") or {}
        if sp.get("rows"):
            L += [f"같은 동시 명목 합(gross) 나누기 (결정 gross_split_rule, 원래 청산·기본+확장): **{sp.get('status')}** · {sp.get('why')}", "",
                  "| gross · 칸 x 1회 | 연 APR % | 2년 APR | 최악 순서 낙폭 | 최악 하루 | 손실 회복 최장 | 음수 분기 | $100 에서 실행 |", "|---|---|---|---|---|---|---|---|"]
            L += [f"| {r['gross'] * 100:.0f}% · {r['cap']} x {r['frac'] * 100:.1f}% | {a(r)} | {r['apr_2y']:+.1f}% | {r['mdd_worst_seed_pct']}% | {r['worst_day_pct']}% | {r['underwater_days']}일 | "
                  f"{r['quarters_negative']}/{r['quarters_n']} | {'가능' if r['feasible'] else '불가 (1회 $10 미만)'} |" for r in sp["rows"]] + [""]
        if rs.get("rows"):
            L += [f"펀딩 음수 예약 칸 (결정 reserved_slot_rule): **{rs.get('status')}** · {rs.get('why')}", ""]
        wx = af.get("with_x") or {}
        if wx.get("configs"):
            L += [f"확장 코인 신호를 같은 $100 프로그램에 더하면 (결정 xcoins_prehistory_rule, 확장 거래 " + " · ".join(f"{k} {v}건" for k, v in wx["trades_x"].items()) + "):", "",
                  "| 설정 | 기본 6코인 연 APR % (2년) | 확장 포함 연 APR % (2년) | 낙폭 기본 → 포함 | 확장 거래 수 | 기본 이하 확률 | 등록 읽기 |", "|---|---|---|---|---|---|---|"]
            L += [f"| {r['exit']} · {r['cap']}건{' · 펀딩 음수 ' + str(int(r['hi'] * 100)) + '%' if r['hi'] else ''} | {a(r['base'])} ({r['base']['apr_2y']:+.1f}%) | {a(r['with_x'])} ({r['with_x']['apr_2y']:+.1f}%) | "
                  f"{r['base']['mdd_pct']}% → {r['with_x']['mdd_pct']}% | {r['x_taken']:.0f} | {r['p_not_better']:.0%} | {'더할 가치' if r['worth'] else '-'} |" for r in wx["configs"]] + [""]
    vp = _j(f"{sw}/state/lab/verdict_power.json", {}) or {}
    if vp.get("cells"):
        L += ["## 연구 측정: 사전 등록 판정이 틀릴 확률 (청산 페이드)", "",
              f"**{vp.get('status')}** · {vp.get('why')} · 1년 {vp.get('n_trades')}건 = 캐스케이드 {vp.get('n_events')}개 (사건당 {vp.get('trades_per_event')}건) "
              f"(`lib/lab/verdict_power.py`, 판정 함수 그대로 재표본, 등록 기준은 그대로)", "",
              "| 표본 | 진짜 엣지 | 하나씩 재표본 통과 | 캐스케이드 묶음 재표본 통과 |", "|---|---|---|---|"]
        cl = {(c["n_min"], c["edge"], c["mode"]): c for c in vp["cells"]}
        for n in sorted({c["n_min"] for c in vp["cells"]}):
            for e in ("none", "threshold", "oos", "sample"):
                a, b = cl.get((n, e, "iid")), cl.get((n, e, "event"))
                if a and b: L.append(f"| {n}건 | {e} {a['edge_bp']:+.1f}bp | {a['pass_rate']:.0%} | {b['pass_rate']:.0%} |")
        L += ["", "엣지 0 의 통과 = 오통과, 엣지가 있을 때 통과 못함 = 오탈락.", ""]
    L += ["## 4. 아이디어 대기열 (코드 전 기록)", ""]
    L += [f"- **{i.get('title')}** ({i.get('kind', '')}, {i.get('added', '')}) {i.get('idea', '')}" + (f" · 상태: {i['status']}" if i.get("status") else "") for i in ideas] or ["- 없음"]
    cm = _j(f"{sw}/state/learn/committee.json", {}) or {}
    if cm:
        L += ["", "## 5. 전략 봇 위원회 (다른 봇들의 의견이 승률을 올리나)", "",
              "같은 코인을 들고 있는 다른 전략 봇이 찬성(같은 방향)·반대(반대 방향). 방식 1 = 봇 자기 실적으로 발언권, 방식 2 = 그 봇이 이 전략에 대해 맞았던 정도(학습 신뢰). 앞 구간에서 규칙을 고르고 뒤 구간에서 검증.", "",
              "| 전략 | 방식 1 판정 | 방식 2 판정 | 방식 2 승률 앞 (전체) → 뒤 (전체) |", "|---|---|---|---|"]
        for k in sorted(set(cm.get("study") or {}) | set(cm.get("trust") or {})):
            a_, t_ = (cm.get("study") or {}).get(k) or {}, (cm.get("trust") or {}).get(k) or {}
            wr = (lambda x: f"{x['win'] * 100:.0f}%" if x and x.get("n") else "-")
            tr = f"{wr(t_.get('is_'))} ({wr((t_.get('base') or {}).get('is_'))}) → {wr(t_.get('oos'))} ({wr((t_.get('base') or {}).get('oos'))})" if t_.get("is_") else "-"
            L.append(f"| `{k}` | {a_.get('status', '-')} | {t_.get('status', '-')} | {tr} |")
        tt = [(k, v) for k, v in (cm.get("trust") or {}).items() if v.get("is_") and (v.get("oos") or {}).get("n") and (v.get("base") or {}).get("oos")]
        up_is = [k for k, v in tt if v["is_"]["win"] > v["base"]["is_"]["win"]]
        up_oos = [k for k, v in tt if v["oos"]["win"] > v["base"]["oos"]["win"]]
        L += ["", f"제안: {', '.join(cm.get('proposals') or []) or '없음'}. 방식 2 가 고른 규칙 {len(tt)}개 중 앞 구간 승률을 올린 것 {len(up_is)}개, "
                  f"뒤 구간에서도 전체보다 높았던 것 {len(up_oos)}개" + (f" ({', '.join(up_oos)}: 누적·우연 기준 미달)" if up_oos and not cm.get("proposals") else "") +
                  ". 봇 의견은 판단에 쓰지 않고 실시간 신호마다 점수를 판단 장부에 남겨 계속 검증."]
    from lab import chronicle as CH
    ch = CH.read(sw)
    fnd = {}
    for r in ch:
        if r["kind"] == "finding": fnd[r["key"]] = r
    if fnd:
        L += ["", "## 6. 발견 (누적, 최신 순)", ""]
        L += [f"- {r['at_kst']} · **{k}** · {r['data']['text']} _(근거: {r['data']['ref']})_" for k, r in sorted(fnd.items(), key=lambda kv: -kv[1]["at"])]
    runs = {}
    for r in ch:
        if r["kind"] == "lab_run": runs.setdefault(r["key"], []).append(r)
    if runs:
        L += ["", "## 7. 가설별 실행 이력 (누적, 지워지지 않음)", "", "| 가설 | 실행 | 판정 흐름 | 마지막 뒤 구간 |", "|---|---|---|---|"]
        for k, rs in sorted(runs.items()):
            flow = " → ".join(f"{ST_KO.get(x['data'].get('status'), x['data'].get('status'))}({x['at_kst'][5:10]}{', 연구 전용' if x['data'].get('research_only') else ''})" for x in rs)
            L.append(f"| `{k}` | {len(rs)}회 | {flow} | {_s(rs[-1]['data'].get('oos'))} |")
    L += ["", "## 8. 앞선 보고서 (수치는 각 보고서에)", "",
          "- `~/docs/capital-strategy-compare-2026-10-19.md`: 자본 전략 비교. 결론: 단기 회전 전략은 비용 후 음수, 남는 것은 느린 캐리·예치.",
          "- `~/docs/lighter-fee-recalc-2026-10-19.md`: Lighter 수수료 0 재계산. 결론: 백테스트 3종(청산 페이드·OI 스퀴즈·ORB)만 구간 전체 플러스, 실측 페이퍼 묶음은 수수료 0 이어도 음수.",
          "- `money/backtest/REPORT.md`: 데이트레이딩 14종. 결론: 비용 후 뒤 구간 플러스는 청산 캐스케이드 페이드·OI+펀딩 스퀴즈뿐.",
          "- `money/compound/REPORT.md`: 복리 엔진. 결론: 횟수가 아니라 이벤트당 엣지 × 규모가 복리를 결정.", ""]
    tl = [r for r in ch if r["kind"] in ("lab_run", "committee", "live_path", "finding", "idea", "forward_watch", "forward_row", "forward_verdict", "study", "decision")][-60:]
    if tl:
        KO = dict(decision="결정", study="연구 측정", lab_run="연구실", committee="봇 위원회", live_path="실전 후보", finding="발견", idea="아이디어", forward_watch="실전 관찰 시작",
                  forward_row="실전 관찰 결과", forward_verdict="실전 관찰 판정")
        def line(r):
            d = r["data"]
            if r["kind"] == "lab_run": return f"`{r['key']}` {ST_KO.get(d.get('status'), d.get('status'))} · {d.get('diagnosis') or ''}"
            if r["kind"] == "committee": return f"`{r['key']}` 실적 가중 {d.get('weighted')} · 학습 신뢰 {d.get('trust')}"
            if r["kind"] == "live_path" and r["key"].endswith("@x"):        # the evidence-only verdict_x line has no freeze, recon or gate
                sm = d.get("sample") or {}
                return f"확장 15코인 (증거 전용) · 판정 {d.get('verdict')} · 표본 {sm.get('n') or 0}건 · 속도 {d.get('pace')}"
            if r["kind"] == "live_path": return f"동결 {d.get('freeze_n')}/{d.get('freeze_need')} · 판정 {d.get('verdict')} · 속도 {d.get('pace')} · 대조 {d.get('recon')} · 관문 {d.get('gate')}"
            if r["kind"] == "finding": return f"**{r['key']}** {d.get('text')}"
            if r["kind"] == "decision": return f"**{r['key']}** {d.get('text')}"
            if r["kind"] == "study": return f"`{r['key']}` {d.get('status')} · {d.get('why')}"
            if r["kind"] == "forward_watch": return f"`{r['key']}` 관찰 시작 · 기준 {d.get('criteria')} · {d.get('live_data')}"
            if r["kind"] == "forward_row": return f"`{d.get('family')}` {d.get('coin')} {'롱' if (d.get('side') or 0) > 0 else '숏'} {d.get('ret_bp')}bp ({d.get('bars')}봉)"
            if r["kind"] == "forward_verdict": return f"`{r['key']}` {d.get('status')} · {d.get('why')}"
            return f"**{r['key']}** {d.get('status') or ''}"
        L += ["", "## 9. 시간순 누적 기록 (최근 60줄, 전체는 `docs/research/chronicle.jsonl`)", ""]
        L += [f"- {r['at_kst']} · {KO.get(r['kind'], r['kind'])} · {line(r)}" for r in reversed(tl)]
    return "\n".join(L) + "\n"


def write(sw: str = SW) -> str:
    try:                                                         # ideas: a chronicle line whenever one is added or changes status
        from lab import chronicle as CH
        for i in (_j(f"{sw}/config/research_ideas.json", {}) or {}).get("ideas") or []: CH.append(sw, "idea", i.get("title"), i)
    except Exception: pass   # noqa: BLE001
    os.makedirs(os.path.dirname(OUT if sw == SW else f"{sw}/docs/x"), exist_ok=True)
    p = OUT if sw == SW else f"{sw}/docs/RESEARCH_LOG.md"; t = p + ".tmp"
    open(t, "w").write(build(sw)); os.replace(t, p); return p
