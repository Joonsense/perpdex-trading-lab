"""Morning summary (lib/learn/morning.py): off by default, once per KST date after at_kst, same facts as the top card."""
import os, sys, time
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
from learn import morning as MO  # noqa: E402

T = 1_800_000_000.0   # 2027-01-15 08:00 UTC = 17:00 KST


def test_due_only_when_enabled_after_time_once_per_kst_date():
    on = dict(morning=dict(enabled=True, at_kst="07:30"))
    assert not MO.due({}, {}, T) and not MO.due(dict(morning=dict(enabled=False)), {}, T)
    assert MO.due(on, {}, T)
    today = time.strftime("%Y-%m-%d", time.gmtime(T + MO.KST))
    assert not MO.due(on, dict(date=today), T)
    assert not MO.due(dict(morning=dict(enabled=True, at_kst="18:00")), {}, T)


def test_compose_counts_since_and_lists_what_needs_kai():
    b = dict(series=[[T - 30 * 3600, 10.0, 100, 40], [T - 20 * 3600, 12.0, 104, 42], [T, 15.5, 110, 45]],
             samples=[dict(name="청산 페이드 · 기본 6코인", n_min=30, points=[[T - 50 * 3600, 1.0], [T - 3600, None]])],
             health_bad=[dict(name="캐리 스캐너", state="멈춤", age_min=600)],
             stale_code=[dict(job="com.swan.paper.learn", n=3)], chronicle=[dict(at=T - 100, kind="finding", key="k1")])
    txt = MO.compose(b, dict(decisions=[dict(q="켤까")], verdict=dict(status="pass", strategy="f")), T - 24 * 3600, T)
    assert "손익 +$5.50" in txt and "끝난 거래 10건 5승" in txt   # base = the last point at or before since and "페이드 기본 6코인 2/30 (+1)" in txt
    assert "확인 필요 4건" in txt and "재시작 승인 대기: learn" in txt and "판정 f: pass" in txt and "새 발견·결정 1건: k1" in txt
    quiet = MO.compose(dict(series=b["series"]), {}, T - 24 * 3600, T)
    assert "확인 필요 없음" in quiet
