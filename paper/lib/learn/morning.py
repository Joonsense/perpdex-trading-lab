"""Morning summary to the owner's phone (2026-10-29 "내가 매우 편하도록"): ONE message a day at most, the same facts as the dashboard's
top card (lib/dash/brief.py) since the last summary. OFF until owner turns it on: config/notify.json
  "morning": {"enabled": false, "at_kst": "07:30"}
Memory rule (alert on bad news only): normal days get 0 to 1 messages, so this is the one; bad news still goes out on its own
through learn.readiness the moment it happens. Called from learn.readiness.run every 5 minutes; sends when the KST clock has
passed at_kst and nothing went out for that KST date. state/learn/morning.json keeps the last date and text, and the text is
written there every run (enabled or not) so the dashboard can show what would be sent. OBSERVATION ONLY: no order, no config."""
from __future__ import annotations
import json, os, time

LIVE = False
KST = 9 * 3600


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def compose(b: dict, readiness: dict, since: float, now: float) -> str:
    """b: dash.brief.build output; readiness: learn.readiness snapshot. Plain text, no emoji, newest facts only."""
    tm = lambda t: time.strftime("%m-%d %H:%M", time.gmtime(t + KST))
    S = b.get("series") or []
    base = next((p for p in reversed(S) if p[0] <= since), S[0] if S else None); last = S[-1] if S else None
    lines = [f"[SWAN 아침] {tm(now)} KST · {tm(since)} 부터 {(now - since) / 3600:.0f}시간 (페이퍼, 실돈 주문 없음)"]
    if base and last:
        dp = (last[1] or 0) - (base[1] or 0); dt = (last[2] or 0) - (base[2] or 0); dw = (last[3] or 0) - (base[3] or 0)
        lines.append(f"손익 {'+' if dp >= 0 else '−'}${abs(dp):.2f} (14개 장부) · 끝난 거래 {dt}건" + (f" {dw}승" if dt else ""))
    sm = []
    for v in b.get("samples") or []:
        new = sum(1 for p in v["points"] if p[0] >= since)
        sm.append(f"{v['name'].replace('청산 페이드 · ', '페이드 ')} {len(v['points'])}/{v.get('n_min') or 30}" + (f" (+{new})" if new else ""))
    if sm: lines.append("판정 " + " · ".join(sm))
    todo = []
    for h in b.get("health_bad") or []:
        a = h.get("age_min"); todo.append(f"데이터 {h['name']} {h['state']} ({'없음' if a is None else f'{a / 60:.0f}시간 전' if a >= 120 else f'{a:.0f}분 전'})")
    for j in b.get("stale_code") or []:
        todo.append(f"재시작 승인 대기: {j['job'].replace('com.swan.paper.', '')} (코드 {j['n']}개 파일 바뀜)")
    for k in ("verdict", "verdict_x", "verdict_sq", "verdict_q"):
        v = (readiness or {}).get(k) or {}
        if v.get("status") in ("pass", "fail", "futile"): todo.append(f"판정 {v.get('strategy')}: {v.get('status')}")
    dec = (readiness or {}).get("decisions") or []
    if dec: todo.append(f"결정 대기 {len(dec)}건: " + " / ".join(d.get("q", "")[:40] for d in dec[:3]))
    lines.append(f"확인 필요 {len(todo)}건" if todo else "확인 필요 없음: 그대로 두면 됨")
    lines += [f"- {x}" for x in todo[:8]]
    ch = [c for c in b.get("chronicle") or [] if c["at"] >= since and c["kind"] in ("finding", "decision")]
    if ch: lines.append(f"새 발견·결정 {len(ch)}건: " + ", ".join(c["key"] for c in ch[:4]))
    lines.append("자세히: 대시보드 맨 위 '지난 확인 뒤'")
    return "\n".join(lines)


def due(cfg: dict, st: dict, now: float) -> bool:
    m = (cfg or {}).get("morning") or {}
    if not m.get("enabled"): return False
    hh, mm = (int(x) for x in str(m.get("at_kst") or "07:30").split(":"))
    k = time.gmtime(now + KST)
    return (k.tm_hour, k.tm_min) >= (hh, mm) and st.get("date") != time.strftime("%Y-%m-%d", k)


def run(sw: str, readiness: dict, send=True) -> str | None:
    """Compose every call (preview), send at most once per KST date when enabled. Never raises."""
    try:
        import sys
        if f"{sw}/lib" not in sys.path: sys.path.insert(0, f"{sw}/lib")
        from dash import brief as BF
        now = time.time(); p = f"{sw}/state/learn/morning.json"; st = _j(p, {}) or {}
        since = max(st.get("sent_at") or now - 24 * 3600, now - 48 * 3600)
        txt = compose(BF.build(sw, _health(sw)), readiness, since, now)
        cfg = _j(f"{sw}/config/notify.json", {}) or {}; sent = False
        if send and due(cfg, st, now):
            from learn import notify as NT
            NT.send([dict(kind="milestone", text=txt)], sw); sent = True
            st.update(date=time.strftime("%Y-%m-%d", time.gmtime(now + KST)), sent_at=now, text=txt)
        st.update(preview=txt, preview_at=now, enabled=bool((cfg.get("morning") or {}).get("enabled")), at_kst=(cfg.get("morning") or {}).get("at_kst", "07:30"))
        t = p + ".tmp"; json.dump(st, open(t, "w"), ensure_ascii=False); os.replace(t, p)
        return txt if sent else None
    except Exception: return None   # noqa: BLE001


def _health(sw: str) -> list:
    try:
        from dash import data as DD
        return DD.health_now()
    except Exception: return []   # noqa: BLE001
