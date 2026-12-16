"""Lab reflection: what a run says, the lesson, and what the lab does next (deterministic rules, no model).
RESEARCH / PAPER ONLY.

next actions
  refine    run the family's refinement grid once (same checks, the trial count grows: the p-value bar tightens with it)
  observe   candidate: record its live signals in the decision ledger (observation only); plans need the owner's approval
  recheck   hold: re-run after HOLD_DAYS for more October / later holdout trades
  retire    stop spending runs on it (failed after refinement, or a structural failure)
  wait_sample  only sample-size checks failed (OOS count, chance) while money, loss size, months and the other coins pass:
            no more grids (that would be fishing for a pass); wait for forward trades (decision ledger) and re-check later
  condition the run's in-sample trades show one market bucket clearly better than the rest: try "family + that condition"
            once as a child (family@dim=bucket); the parent's own next step (refine / retire) still applies afterwards
"""
from __future__ import annotations

LIVE = False
HOLD_DAYS = 7


def reflect(r: dict, refined_before: bool) -> dict:
    ck = {c["name"]: c["ok"] for c in (r.get("checks") or [])}
    bad = {n for n, ok in ck.items() if not ok}
    if r["status"] == "fail" and bad and bad <= {"뒤 구간 표본", "우연 아님"} and ck.get("다른 코인 15개") and ck.get("뒤 구간 손실 ≤ 이익"):
        return dict(diagnosis="표본 대기: 표본 수만 부족", lesson="이익·손실 크기·월별·다른 코인 15개는 통과, 뒤 구간 거래 수와 우연 확률만 미달",
                    next="wait_sample", note=f"조합을 더 돌리지 않음 (끼워맞추기 방지) · 실전 표본으로 {HOLD_DAYS * 2}일마다 재검증")
    out = _reflect(r, refined_before)
    pr = r.get("proposal")
    if pr and r["status"] == "fail" and not r.get("condition"):
        out["condition"] = pr
        out["note"] = (out.get("note") or "") + f" · 다음 실험 후보: 이 가설 + '{pr['label']}' 조건 (앞 구간 거래에서 승률이 뚜렷이 높았던 구간)"
    return out


def _reflect(r: dict, refined_before: bool) -> dict:
    st, ck = r["status"], {c["name"]: c for c in (r.get("checks") or [])}
    bad = [n for n, c in ck.items() if not c["ok"]]
    if st == "candidate":
        return dict(diagnosis="검사 전부 통과", lesson="앞·뒤 구간, 다른 코인, 10월 holdout 모두 이익이고 손실 ≤ 이익",
                    next="observe", note="실시간 신호를 판단 장부에 관찰 전용으로 기록. 플랜 대상 편입은 운영자 승인 필요")
    if st == "hold":
        return dict(diagnosis="10월 holdout 판정 보류", lesson=r.get("holdout_note") or "holdout 표본 부족", next="recheck",
                    note=f"{HOLD_DAYS}일 뒤 다시 검증")
    if r.get("stage") == "in_sample":
        s = r.get("is_") or {}
        if (s.get("win") or 0) > 0.5 and (s.get("mean_bp") or 0) <= 0:
            d, l = "자주 이기지만 크게 짐", "승률은 있으나 평균 손실이 커서 비용 후 손실: 손절을 짧게 하거나 이익 잠금이 필요한 구조"
        elif (s.get("n") or 0) < 30:
            d, l = "신호가 너무 드묾", "1년 6코인에서 표본 30건 미만: 조건을 완화하거나 코인을 늘려야 평가 가능"
        elif (s.get("mean_bp") or 0) >= 5 and (s.get("avg_loss_bp") or 0) > (s.get("avg_win_bp") or 0) > 0:
            d, l = "이기지만 평균 손실이 더 큼", "비용 후 평균은 플러스지만 평균 손실이 평균 이익보다 커서 손실 ≤ 이익 기준 미달: 고정 보유 시간 대신 손절·청산 구조가 필요"
        elif (s.get("mean_bp") or 0) >= 5 and s.get("pf") is not None and s["pf"] < 1.2:
            d, l = "엣지가 얇음 (PF 미달)", f"비용 후 평균은 플러스지만 PF {s['pf']} < 1.2: 이익 합이 손실 합을 넉넉히 넘지 못해 실전 흔들림을 못 견딤"
        else:
            d, l = "비용 후 엣지 없음", "가설 자체가 Lighter 비용을 넘는 움직임을 만들지 못함"
        return dict(diagnosis=d, lesson=l, next="retire" if refined_before else "refine",
                    note="정밀화 격자로 한 번 더" if not refined_before else "정밀화 뒤에도 실패: 중단")
    lessons = []
    if "승률 유지" in bad or "월별 이익" in bad: lessons.append("앞 구간에서만 좋았음: 과적합 또는 특정 국면 의존")
    if "뒤 구간 손실 ≤ 이익" in bad: lessons.append("뒤 구간에서 평균 손실이 커짐: 손절 구조 문제")
    if "다른 코인 15개" in bad: lessons.append("다른 코인 15개에서 기준 미달: 일반화 안 됨")
    if "우연 아님" in bad: lessons.append("시험한 조합 수 대비 결과가 우연일 가능성을 배제 못 함")
    if "10월 holdout" in bad: lessons.append("최근(10월) 시장에서 약화")
    if "뒤 구간 표본" in bad: lessons.append("뒤 구간 거래가 너무 적어 판단 불가")
    if "뒤 구간 거래당" in bad or "뒤 구간 PF" in bad: lessons.append("뒤 구간 비용 후 이익 부족")
    struct = "다른 코인 15개" in bad and ("승률 유지" in bad or "월별 이익" in bad)
    return dict(diagnosis="검증 실패: " + ", ".join(bad), lesson=" · ".join(lessons) or "검증 실패",
                next="retire" if refined_before or struct else "refine",
                note="구조적 실패(다른 코인·시간 모두): 중단" if struct and not refined_before else ("정밀화 격자로 한 번 더" if not refined_before else "정밀화 뒤에도 실패: 중단"))
