import os, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest
from fundingbot import rank, snapshots, telegram, pro
from fundingbot.format import free_message, FOOTER, MAX_LEN
from fundingbot.venues import walk, variational_fill, norm_symbol

H = 8760


def rec(v, s, apr, px=1.0, oi=5e6, vol=5e6, iv=1):
    return dict(symbol=s, venue=v, hourly=apr / 100 / H, interval_h=iv, mark=px, oi_usd=oi, vol_usd=vol, book_key=s)


def flat_fill(slip_bps):
    def f(r, n):
        return (r["mark"] * (1 + slip_bps / 2e4), r["mark"] * (1 - slip_bps / 2e4))
    return f


def test_walk_and_thin_book():
    asks = [(100.0, 1.0), (101.0, 1.0)]
    assert walk(asks, 100) == 100.0
    assert abs(walk(asks, 201) - 201 / (1 + 101 / 101)) < 1e-9
    assert walk(asks, 1_000) is None


def test_variational_interp():
    q = {"size_1k": {"bid": "99", "ask": "101"}, "size_100k": {"bid": "89", "ask": "111"}}
    b, s = variational_fill(q, 50_500)
    assert abs(b - 106) < 1e-9 and abs(s - 94) < 1e-9


def test_symbol_norm():
    assert norm_symbol("1000PEPE") == "KPEPE" and norm_symbol("kPEPE") == "KPEPE" and norm_symbol("eth") == "ETH"


def test_net_apr_breakeven_math():
    recs = [rec("lighter", "AAA", -10), rec("hyperliquid", "AAA", 30)]
    r = rank.rank(recs, fill_fn=flat_fill(0))[0]
    assert (r["long_venue"], r["short_venue"]) == ("lighter", "hyperliquid")
    assert r["gross_apr"] == 40 and r["fees_rt_pct"] == 0.09
    assert abs(r["net_apr"] - (40 - 0.09 * H / 168)) < 0.01
    assert abs(r["breakeven_h"] - 0.09 / (40 / H)) < 0.1
    assert "both legs receive funding" in r["flags"]


def test_slippage_reduces_net_and_reorders():
    recs = [rec("lighter", "AAA", 0), rec("variational", "AAA", 50, iv=8),
            rec("lighter", "BBB", 0), rec("variational", "BBB", 45, iv=8)]
    def fill(r, n):
        bps = 80 if r["symbol"] == "AAA" else 2
        return (r["mark"] * (1 + bps / 2e4), r["mark"] * (1 - bps / 2e4))
    rows = rank.rank(recs, fill_fn=fill)
    assert [r["symbol"] for r in rows] == ["BBB", "AAA"]
    assert rows[1]["slippage_rt_pct"] == pytest.approx(1.6, abs=1e-6)
    assert "different settlement intervals" in rows[0]["flags"]


def test_filters_price_gap_oi_thin_book():
    recs = [rec("lighter", "GAP", 0, px=1.0), rec("bybit", "GAP", 50, px=1.5),
            rec("lighter", "LOWOI", 0), rec("bybit", "LOWOI", 50, oi=10),
            rec("lighter", "THIN", 0), rec("bybit", "THIN", 50)]
    rows = rank.rank(recs, fill_fn=lambda r, n: None if r["symbol"] == "THIN" else flat_fill(1)(r, n))
    assert rows == []


def test_one_row_per_symbol():
    recs = [rec("lighter", "AAA", 0), rec("dydx", "AAA", 5), rec("bybit", "AAA", 40)]
    rows = rank.rank(recs, fill_fn=flat_fill(1))
    assert len(rows) == 1 and rows[0]["short_venue"] == "bybit"


def _rows(n=8):
    recs = []
    for i in range(n):
        recs += [rec("lighter", f"S{i}", 0), rec("extended", f"S{i}", 20 + i)]
    return rank.rank(recs, fill_fn=flat_fill(1))


def test_free_message_format():
    m = free_message(_rows(), 1_792_400_000, "https://example.com/wl")
    assert m.count("Long ") == 5 and "1. S7" in m and "S2" not in m
    assert FOOTER in m and "https://example.com/wl" in m and "delayed 60 min" in m
    for word in ("guaranteed", "profit", "buy now", "signal"):
        assert word not in m.lower()
    assert len(m) <= MAX_LEN and "Lighter (1h)" in m


def test_free_message_placeholder_and_escape():
    rows = _rows(1)
    rows[0]["symbol"] = "A<B"
    m = free_message(rows, 0)
    assert "A&lt;B" in m and "{{WAITLIST_URL}}" in m


def test_empty_message_still_has_footer():
    assert FOOTER in free_message([], 0)


def test_delayed_snapshot_pick(tmp_path):
    now = 1_792_400_000
    for age_min in (0, 30, 62, 125):
        snapshots.save(str(tmp_path), [{"age": age_min}], [], now - age_min * 60)
    s = snapshots.pick_delayed(str(tmp_path), 60, now=now)
    assert s["rows"][0]["age"] == 62
    assert snapshots.pick_delayed(str(tmp_path / "none"), 60, now=now) is None


def test_dry_run_writes_file_and_never_calls_network(tmp_path, monkeypatch):
    monkeypatch.setenv("DRY_RUN", "1")
    monkeypatch.setattr(telegram.requests, "post", lambda *a, **k: (_ for _ in ()).throw(AssertionError("network")))
    r = telegram.send("hi", str(tmp_path))
    assert r["mode"] == "dry_run" and open(r["path"]).read() == "hi"


def test_live_send_requires_token(tmp_path, monkeypatch):
    monkeypatch.setenv("DRY_RUN", "0")
    monkeypatch.delenv("TELEGRAM_BOT_TOKEN", raising=False)
    with pytest.raises(RuntimeError):
        telegram.send("hi", str(tmp_path))


def test_pro_stub():
    rows = _rows()
    hits = pro.match(rows, pro.AlertRule(min_net_apr=20, max_breakeven_h=None))
    assert hits and all(r["net_apr"] >= 20 for r in hits)
    assert "PRO PREVIEW" in pro.pro_alert(rows, pro.AlertRule())
    assert pro.NoPayments().tier("x") == "free"
    with pytest.raises(NotImplementedError):
        pro.deliver_pro()
