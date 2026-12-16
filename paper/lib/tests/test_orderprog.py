"""Order programs (lib/learn/orderprog.py): the Lighter $100 design in shadow. Fixed quotes only, nothing is sent."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
import pandas as pd  # noqa: E402
from learn import orderprog as OP  # noqa: E402

SPEC = dict(key=2, step=0.001, min_base=0.055, min_quote=10.0, taker=0.0)
C = dict(wallet="L100", venue="lighter", notional_usd=12.0, max_concurrent=2, max_gross_usd=25.0, max_loss_per_trade_usd=0.5,
         daily_loss_usd=1.0, max_slip_bp=15.0, stale_s=10, exit_on_signal=False, symbols=["SOL", "BTC"], kill_files=[])
T0 = pd.Timestamp("2026-10-22 01:00:05", tz="UTC").timestamp()
RULE = dict(tp=3.0, sl=3.0, T=4, sig=True, be=None)
ROW = dict(at="2026-10-22 01:00:05+00:00", symbol="SOL", side=1, px=100.0, atr=0.003, rule=RULE, strategies=["liquidation_cascade_fade"])
Q = lambda bid, ask, ts=T0: dict(bid=bid, ask=ask, ts=ts)


def mk(row=ROW, quote=None, progs=None, c=C, at=T0):
    return OP.compile_program("s1", row, quote or Q(99.99, 100.01), SPEC, c, progs or {}, at)


def test_qty_on_grid_above_minimums():
    assert OP.qty_for(100.0, SPEC, 12.0) == 0.12
    assert OP.qty_for(100.0, dict(SPEC, min_base=0.2), 12.0) == 0.2
    assert OP.qty_for(0.082, dict(step=1.0, min_base=65.0, min_quote=10.0), 12.0) == 147.0       # DOGE: $12 / 0.082 rounded up to the lot
    q = OP.qty_for(1.356, dict(step=1.0, min_base=4.0, min_quote=10.0), 12.0); assert q * 1.356 >= 12.0


def test_compile_open_with_resting_oco():
    p = mk()
    assert p["state"] == "open" and p["entry"] == 100.01 and p["qty"] == 0.12 and p["entry_vs_ref_bp"] == 1.0
    assert abs(p["stop"] - 100.01 * (1 - 0.009)) < 1e-9 and abs(p["tp"] - 100.01 * 1.009) < 1e-9
    legs = {i["id"].split(":")[1]: i for i in p["intents"]}
    assert legs["entry"]["order"]["type"] == "ioc" and not legs["entry"]["reduce_only"]
    assert legs["stop"]["reduce_only"] and legs["tp"]["reduce_only"] and legs["entry"]["group"]["id"] == legs["stop"]["group"]["id"] == legs["tp"]["group"]["id"]
    assert (legs["entry"]["group"]["role"], legs["stop"]["group"]["role"]) == ("trigger", "oco") and legs["stop"]["lighter"]["order_type"] == "ORDER_TYPE_STOP_LOSS"
    assert legs["stop"]["side"] == -1 and legs["stop"]["trigger"]["px"] == p["stop"]
    assert p["time_exit_at"] == pd.Timestamp("2026-10-22 02:15", tz="UTC").timestamp()       # ceil(signal, 15m) + 4 bars, as the ledger
    assert len(p["fills"]) == 1 and p["fills"][0]["mode"] == "shadow_prog"


def test_pre_trade_rejections():
    assert mk(quote=Q(99.99, 100.01, T0 - 30))["reject"] == ["stale_book"]
    assert "symbol_not_allowed" in mk(dict(ROW, symbol="XRP"))["reject"]
    op = dict(a=dict(state="open", qty=0.12, entry=100.0), b=dict(state="open", qty=0.12, entry=100.0))
    assert "max_concurrent" in mk(progs=op)["reject"]
    assert "max_gross" in mk(progs=dict(a=dict(state="open", qty=0.2, entry=100.0)))["reject"]
    assert "loss_at_stop" in mk(row=dict(ROW, atr=0.02))["reject"]                              # 6% stop on $12 = $0.72 > $0.5
    lost = dict(a=dict(state="closed", pnl_usd=-1.2, closed_at=T0 - 60))
    assert "daily_loss" in mk(progs=lost)["reject"]
    assert "no_exit_rule" in mk(row=dict(ROW, rule={}))["reject"]


def test_kill_file(tmp_path):
    k = tmp_path / "KILL"; k.write_text("x")
    p = mk(c=dict(C, kill_files=[str(k)])); assert p["state"] == "rejected" and p["reject"][0].startswith("kill file")


def test_ioc_outside_limit_aborts():
    p = mk(quote=Q(100.0, 100.5)); assert p["state"] == "aborted" and "fills" not in p     # ask 50bp above mid > 15bp limit? mid 100.25 -> limit 100.40


def test_long_stop_fills_at_bid_with_gap():
    p = mk()
    assert not OP.step(p, T0 + 1, Q(99.5, 99.52), c=C)
    assert OP.step(p, T0 + 2, Q(99.0, 99.02), c=C)                                              # mid 99.01 < stop 99.11
    assert p["state"] == "closed" and p["exit_leg"] == "stop" and p["exit"] == 99.0
    assert p["ret_bp"] == round((99.0 / 100.01 - 1) * 1e4, 2) and p["pnl_usd"] < 0 and len(p["fills"]) == 2 and p["fills"][1]["side"] == -1


def test_short_take_profit_and_time_exit():
    p = mk(row=dict(ROW, side=-1), quote=Q(99.99, 100.01))
    assert p["entry"] == 99.99 and p["tp"] < 99.99
    assert OP.step(p, T0 + 5, Q(99.0, 99.02), c=C) and p["exit_leg"] == "tp" and p["exit"] == 99.02 and p["ret_bp"] > 0
    p = mk()
    te = p["time_exit_at"]
    assert not OP.step(p, te - 1, Q(100.2, 100.22, te - 1), c=C)
    assert OP.step(p, te, Q(100.2, 100.22, te), c=C) and p["exit_leg"] == "time" and p["intents"][-1]["reduce_only"]


def test_lock_profit_and_blind_and_signal_exit():
    p = mk(row=dict(ROW, rule=dict(RULE, be=1.0)))
    assert OP.step(p, T0 + 1, Q(100.4, 100.42), c=C) and p["lock_done"] and p["stop"] > p["entry"]
    assert OP.step(p, T0 + 2, Q(100.0, 100.02), c=C) and p["exit_leg"] == "stop" and p["ret_bp"] < 0.5
    p = mk(); OP.step(p, T0 + 50, Q(99.9, 100.1, T0), c=C); assert p["blind_s"] == 1.0 and p["state"] == "open"
    assert not OP.step(p, T0 + 3, Q(100.0, 100.02), False, C)                                  # exit_on_signal off: the verdict sample has none
    assert OP.step(p, T0 + 3, Q(100.0, 100.02), False, dict(C, exit_on_signal=True)) and p["exit_leg"] == "signal"


def test_glue_idempotent_and_writes_fills(monkeypatch, tmp_path):
    monkeypatch.setattr(OP, "STORE", str(tmp_path / "p.json")); monkeypatch.setattr(OP, "FILLS", str(tmp_path / "f.jsonl"))
    monkeypatch.setattr(OP, "_PROGS", None); monkeypatch.setattr(OP, "cfg", lambda: C); monkeypatch.setattr(OP, "_LAST_TICK", 0.0)
    assert OP.on_signal("s0", ROW, Q(99.99, 100.01), T0, {"SOL": SPEC})["reject"] == ["no_tick_runner"]
    OP.tick(T0 - 1, lambda c: None)
    p = OP.on_signal("s1", ROW, Q(99.99, 100.01), T0, {"SOL": SPEC}); assert p["state"] == "open"
    assert OP.on_signal("s1", ROW, Q(99.99, 100.01), T0, {"SOL": SPEC}) is p
    assert OP.tick(T0 + 2, lambda c: Q(99.0, 99.02, T0 + 2)) == 1
    fills = [json.loads(x) for x in open(tmp_path / "f.jsonl")]; assert [f["leg"] for f in fills] == ["entry", "stop"]
    assert json.load(open(tmp_path / "p.json"))["programs"]["prog-s1"]["state"] == "closed"
    assert OP.on_signal("s2", ROW, None, T0, {"SOL": SPEC})["state"] == "rejected"
    assert OP.tick(T0, lambda c: 1 / 0) == 0                                                   # never raises


def test_summary_drag_vs_ledger():
    p = mk(); OP.step(p, T0 + 2, Q(99.0, 99.02), c=C)
    s = OP.summary({"prog-s1": p}, {"s1": dict(rule_out=dict(ret_bp=-95.0, win=False))})
    assert s["closed"] == 1 and s["vs_ledger"]["drag_bp"] == round(p["ret_bp"] + 95.0, 2)


def test_paper_only_and_hooks():
    src = open(os.path.join(SW, "lib", "learn", "orderprog.py")).read()
    import re
    assert "LIVE = False" in src and not re.search(r"import requests|import lighter|SignerClient\(|_post\(|_get\(|websocket|private_key|api_key|Keychain", src)
    assert "OP.tick(now" in open(os.path.join(SW, "bin", "live.py")).read()
    assert "OP.signal_or_queue(s_[\"signal_id\"]" in open(os.path.join(SW, "bin", "learn.py")).read()


def test_go_live_gate():
    c = dict(go_live_gate=dict(min_closed=2, min_drag_bp=-5.0, min_mean_bp=5.0, max_blind_s=60.0, max_abort_share=0.1))
    pr = {"a": dict(state="closed", blind_s=0), "b": dict(state="closed", blind_s=0)}
    assert OP.gate(dict(closed=1), c, pr)["status"] == "insufficient"
    ok = dict(closed=2, mean_bp=8.0, vs_ledger=dict(drag_bp=-2.0))
    assert OP.gate(ok, c, pr)["status"] == "pass"
    assert OP.gate(dict(ok, vs_ledger=dict(drag_bp=-6.0)), c, pr)["checks"]["drag"] is False
    assert OP.gate(ok, c, dict(pr, c=dict(state="closed", blind_s=61)))["checks"]["blind"] is False
    assert OP.gate(ok, c, dict(pr, c=dict(state="aborted")))["checks"]["abort"] is False
    assert OP.gate(ok, {}, pr)["status"] == "invalid"


def test_go_live_gate_pinned():
    g = json.load(open(os.path.join(SW, "config", "live_lighter.json")))["go_live_gate"]
    assert {k: v for k, v in g.items() if not k.startswith("_")} == dict(min_closed=20, min_drag_bp=-5.0, min_mean_bp=5.0, max_blind_s=60.0, max_abort_share=0.1)
    assert "owner 2026-10-22 확정" in g["_note"]          # confirmed before any shadow result; changing it needs owner


def test_notional_pinned():
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    assert c["notional_usd"] == 12.0 and "owner 2026-10-22 확정" in c["_note_notional"]


# ---- tick grid + executor hand-off (swan.bracket.v1) ----
from decimal import Decimal as _D  # noqa: E402

TSPEC = dict(SPEC, tick=0.01)


def _swan_bracket_ok(r: dict) -> bool:
    """The checks the SWAN executor repo LighterTradingAdapter.place_bracket and _scaled run before sending (copied rule, keep in sync)."""
    s = 1 if r["side"] == "BUY" else -1
    px, st, sw, tt, tw = (_D(r[k]) for k in ("price", "stop_trigger", "stop_worst", "take_trigger", "take_worst"))
    tick = _D(r["tick"])
    on_grid = all((x / tick) == (x / tick).to_integral_value() for x in (px, st, sw, tt, tw))
    return on_grid and s * (px - st) > 0 and s * (tt - px) > 0 and s * (st - sw) >= 0 and s * (tt - tw) >= 0 and r["order_type"] == "IOC"


def test_bracket_prices_round_conservatively():
    L = OP.bracket_prices(1, 100.0, 99.1234, 100.8766, 0.01, 15.0)
    assert L["entry_limit"] == 100.15 and L["stop_trigger"] == 99.13 and L["take_trigger"] == 100.87      # stop up, take down
    assert L["stop_worst"] <= L["stop_trigger"] and L["take_worst"] <= L["take_trigger"]
    S = OP.bracket_prices(-1, 100.0, 100.8766, 99.1234, 0.01, 15.0)
    assert S["entry_limit"] == 99.85 and S["stop_trigger"] == 100.87 and S["take_trigger"] == 99.13        # mirrored
    assert S["stop_worst"] >= S["stop_trigger"] and S["take_worst"] >= S["take_trigger"]
    assert OP._grid(0.1 + 0.2, 0.1, up=False) == 0.3                                                       # no float artefact


def test_compile_on_grid_and_hand_off_contract():
    for side in (1, -1):
        p = OP.compile_program("s9", dict(ROW, side=side), Q(99.99, 100.01), TSPEC, C, {}, T0)
        assert p["state"] == "open"
        assert _D(str(p["stop"])) % _D("0.01") == 0 and _D(str(p["tp"])) % _D("0.01") == 0
        assert _D(str(p["intents"][0]["order"]["px"])) % _D("0.01") == 0
        r = OP.bracket_intent(p)
        assert r["schema"] == "swan.bracket.v1" and r["mode"] == "shadow" and r["symbol"] == "SOL-PERP"
        assert all(isinstance(r[k], str) for k in ("quantity", "price", "stop_trigger", "stop_worst", "take_trigger", "take_worst"))
        assert _D(r["quantity"]) % _D(str(TSPEC["step"])) == 0 and _swan_bracket_ok(r)
        assert len(r["client_order_id"]) == 32 and r["client_order_id"] == OP.coid_for("s9")
    assert OP.bracket_intent(mk()) is None                                         # no tick in the spec: nothing to hand off
    assert OP.bracket_intent(mk(quote=Q(99.99, 100.01, T0 - 30))) is None          # rejected program


def test_outbox_bracket_on_open_close_on_time(monkeypatch, tmp_path):
    for k, v in (("STORE", tmp_path / "p.json"), ("FILLS", tmp_path / "f.jsonl"), ("OUTBOX", tmp_path / "o" / "b.jsonl")):
        monkeypatch.setattr(OP, k, str(v))
    monkeypatch.setattr(OP, "_PROGS", None); monkeypatch.setattr(OP, "cfg", lambda: C); monkeypatch.setattr(OP, "_LAST_TICK", T0)
    p = OP.on_signal("s7", ROW, Q(99.99, 100.01), T0, {"SOL": TSPEC})
    te = p["time_exit_at"]
    OP.tick(te, lambda c: Q(100.2, 100.22, te))
    rows = [json.loads(x) for x in open(tmp_path / "o" / "b.jsonl")]
    assert [r.get("type", "bracket") for r in rows] == ["bracket", "close"] and rows[1]["reason"] == "time"
    assert rows[0]["client_order_id"] == rows[1]["client_order_id"] and _swan_bracket_ok(rows[0])


def test_edge_for_conservative_then_forward(tmp_path, monkeypatch):
    import os as _os
    _os.makedirs(tmp_path / "state" / "learn"); _os.makedirs(tmp_path / "config")
    json.dump({"strategies": {"f": {"original": {"is_": {"mean_bp": 17.56}, "oos": {"mean_bp": 39.5}}, "is_": {"mean_bp": 25.9}}}},
              open(tmp_path / "state" / "learn" / "exits.json", "w"))
    json.dump({}, open(tmp_path / "config" / "scoring.json", "w"))
    e, src = OP.edge_for("f", str(tmp_path)); assert e == 17.56 and "in-sample" in src                 # never the OOS 39.5
    from learn import verdict as V
    monkeypatch.setattr(V, "state", lambda sw=None: dict(status="pass", strategy="f", sample=dict(n=30, mean_bp=12.3)))
    assert OP.edge_for("f", str(tmp_path)) == (12.3, "forward n=30 (verdict pass)")
    assert OP.edge_for("g", str(tmp_path))[0] is None


def test_bracket_intent_carries_edge():
    p = OP.compile_program("s9", ROW, Q(99.99, 100.01), TSPEC, C, {}, T0)
    r = OP.bracket_intent(p)
    assert "expected_edge_bps" in r and "edge_source" in r


# ---------------- Lighter venue facts (2026-10-22): speed bump, mark-price triggers, uint48 client order index ----------------
CD = dict(C, taker_delay_ms=300, cancel_delay_ms=300, trigger_ref="mark", entry_ttl_s=60)
QM = lambda bid, ask, ts=T0, mark=None: dict(bid=bid, ask=ask, ts=ts, mark=mark)


def test_speed_bump_entry_fills_later_at_the_touch_then():
    p = mk(c=CD)
    assert p["state"] == "sent" and p["entry"] is None and p["fills"] == [] and p["fill_after"] == T0 + 0.3
    assert p["stop"] < 100.01 and p["tp"] > 100.01                                   # the OTOCO children are fixed at send
    st, tp = p["stop"], p["tp"]
    assert not OP.step(p, T0 + 0.1, QM(99.99, 100.01, T0 + 0.1), c=CD)               # still inside the speed bump
    assert OP.step(p, T0 + 1, QM(100.02, 100.04, T0 + 1), c=CD)                      # executes at the ask one tick later
    assert p["state"] == "open" and p["entry"] == 100.04 and p["entry_vs_send_bp"] > 0 and len(p["fills"]) == 1
    assert (p["stop"], p["tp"]) == (st, tp)
    q = mk(c=CD)
    assert OP.step(q, T0 + 1, QM(100.3, 100.32, T0 + 1), c=CD) and q["state"] == "aborted"   # moved past the IOC limit
    r = mk(c=CD)
    assert not OP.step(r, T0 + 30, None, c=CD) and OP.step(r, T0 + 61, None, c=CD) and r["state"] == "aborted"
    sp = OP.compile_program("s8", ROW, Q(99.99, 100.01), TSPEC, CD, {}, T0)
    assert sp["state"] == "sent" and _swan_bracket_ok(OP.bracket_intent(sp))          # the OTOCO is handed off at send


def test_mark_trigger_and_delayed_exits():
    p = mk(c=CD); OP.step(p, T0 + 1, QM(99.99, 100.01, T0 + 1), c=CD)
    assert p["state"] == "open"
    assert not OP.step(p, T0 + 2, QM(99.0, 99.02, T0 + 2, mark=99.5), c=CD)            # mid under the stop, mark above: no trigger
    assert OP.step(p, T0 + 3, QM(99.0, 99.02, T0 + 3, mark=99.0), c=CD)                # mark under the stop: triggered
    assert p["state"] == "open" and p["pending_exit"]["leg"] == "stop" and p["pending_exit"]["fill_after"] == T0 + 3.3
    assert OP.step(p, T0 + 4, QM(98.8, 98.82, T0 + 4, mark=98.8), c=CD)               # fills at the bid after the bump
    assert p["state"] == "closed" and p["exit"] == 98.8 and p["log"][-1]["why"].startswith("stop triggered on mark") and p["trigger_src"]["mark"] == 2
    q = mk(c=CD); OP.step(q, T0 + 1, QM(99.99, 100.01, T0 + 1), c=CD)
    assert OP.step(q, T0 + 2, QM(99.0, 99.02, T0 + 2), c=CD) and q["pending_exit"]["why"].endswith("mid_fallback")
    t = mk(c=CD); OP.step(t, T0 + 1, QM(99.99, 100.01, T0 + 1), c=CD); te = t["time_exit_at"]
    assert OP.step(t, te, QM(100.2, 100.22, te, mark=100.2), c=CD) and t["pending_exit"]["fill_after"] == te + 0.6   # cancel + IOC
    assert not OP.step(t, te + 0.5, QM(100.2, 100.22, te + 0.5, mark=100.2), c=CD)
    assert OP.step(t, te + 1, QM(100.3, 100.32, te + 1, mark=100.3), c=CD) and t["exit_leg"] == "time" and t["exit"] == 100.3


def test_mark_read_through_the_live_closure():
    class Book: lt = {"SOL": dict(bid=1.0, ask=1.1, ts=5.0, mark=1.05)}
    class Live: book = Book()
    self = Live()
    fn = lambda c: (lambda l: dict(bid=l.get("bid"), ask=l.get("ask"), ts=l.get("ts")) if l else None)(self.book.lt.get(c))
    assert OP._with_mark(fn, "SOL")["mark"] == 1.05 and OP._with_mark(fn, "BTC") is None
    assert OP._with_mark(lambda c: dict(bid=1, ask=2, ts=3, mark=9), "SOL")["mark"] == 9


def test_bracket_carries_only_the_swan_id():
    """The the SWAN executor repo Lighter adapter (CP-L1 lighter_trade.to_index) maps the 32-hex SWAN id to Lighter's uint48 index; the
    bracket must not carry a second, different index (removed 2026-10-22)."""
    p = OP.compile_program("s9", ROW, Q(99.99, 100.01), TSPEC, C, {}, T0)
    r = OP.bracket_intent(p)
    assert "lighter_client_order_index" not in r and len(r["client_order_id"]) == 32


def test_live_config_has_the_venue_facts():
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    assert (c["account_tier"], c["taker_delay_ms"], c["cancel_delay_ms"], c["trigger_ref"]) == ("standard", 300, 300, "mark")


# ---------------- maker entry (owner 2026-10-22: limit at the signal close, taker after 15 minutes) ----------------
MSPEC = dict(SPEC, tick=0.01, maker=0.0)
CM = dict(C, entry_mode="maker_then_taker", maker_wait_s=900, taker_delay_ms=300, cancel_delay_ms=300)


def _mk_m(quote=None, at=T0, c=CM, row=ROW):
    return OP.compile_program("m1", row, quote or Q(100.02, 100.04), MSPEC, c, {}, at)


def test_maker_rests_at_the_signal_close_and_fills_on_the_far_touch():
    p = _mk_m()
    assert p["state"] == "resting" and p["maker_limit"] == 100.0 and p["entry"] is None and p["fills"] == [] and p["rest_until"] == T0 + 900
    legs = {i["id"].split(":")[1]: i for i in p["intents"]}
    assert legs["entry"]["order"]["type"] == "limit" and legs["entry"]["order"]["px"] == 100.0 and legs["entry"]["lighter"]["time_in_force"] == "GTT"
    assert legs["entry"]["group"]["role"] == "trigger" and legs["stop"]["reduce_only"] and abs(p["stop"] - 100.0 * (1 - 0.009)) < 0.011   # children from the limit
    assert OP.bracket_intent(p)["order_type"] == "LIMIT" and OP.bracket_intent(p)["price"] == "100"
    assert not OP.step(p, T0 + 5, Q(100.01, 100.03, T0 + 5), c=CM) and p["state"] == "resting"       # ask still above the limit: not filled
    assert OP.step(p, T0 + 40, Q(99.98, 100.0, T0 + 40), c=CM)                                      # ask reaches the limit: filled AT the limit
    assert p["state"] == "open" and p["entry"] == 100.0 and p["entry_vs_ref_bp"] == 0.0 and p["maker_wait_s"] == 40.0 and p["entry_fee"] == 0.0
    assert p["fills"][0]["vwap"] == 100.0 and "maker limit" in p["fills"][0]["note"]
    st = p["stop"]
    assert OP.step(p, T0 + 50, Q(99.0, 99.02, T0 + 50), c=CM) and p["pending_exit"]["leg"] == "stop" and p["stop"] == st


def test_maker_falls_back_to_taker_after_the_wait_and_rearms():
    p = _mk_m(); st0, tp0 = p["stop"], p["tp"]
    for t in (T0 + 300, T0 + 899):
        assert not OP.step(p, t, Q(100.02, 100.04, t), c=CM) and p["state"] == "resting"
    assert OP.step(p, T0 + 900, Q(100.10, 100.12, T0 + 900), c=CM)                                  # 15 min: cancel + IOC at the touch then
    assert p["state"] == "sent" and p["fallback"] and p["entry_type"] == "IOC" and p["fill_after"] == T0 + 900.6 and p["entry_fee"] == 0.0 == MSPEC["taker"]
    assert p["stop"] > st0 and p["tp"] > tp0                                                           # children re-armed from 100.12, not 100.0
    legs = {i["id"].split(":")[1]: i for i in p["intents"]}; assert legs["entry"]["order"]["type"] == "ioc" and legs["stop"]["trigger"]["px"] == p["stop"]
    assert OP.step(p, T0 + 901, Q(100.11, 100.13, T0 + 901), c=CM) and p["state"] == "open" and p["entry"] == 100.13 and len(p["fills"]) == 1
    q = _mk_m()
    assert OP.step(q, T0 + 900, Q(100.40, 100.80, T0 + 900), c=CM) and q["state"] == "aborted"        # wide book at the fallback: the IOC touch is outside mid +- 15bp
    r = _mk_m()
    assert not OP.step(r, T0 + 900, None, c=CM) and OP.step(r, T0 + 961, None, c=CM) and r["state"] == "aborted"   # no quote for the fallback
    s_ = _mk_m()
    assert OP.step(s_, s_["time_exit_at"], Q(100.02, 100.04, s_["time_exit_at"]), c=dict(CM, maker_wait_s=99999)) and s_["state"] == "aborted"


def test_book_already_through_the_close_is_a_taker_entry():
    p = _mk_m(quote=Q(99.90, 99.92))                                                                   # ask under the signal close: crossing -> IOC path
    assert p["state"] == "sent" and p["entry_type"] == "IOC" and p.get("maker_limit") is None and p["entry_limit"] > 99.92
    o = OP.compile_program("m2", ROW, Q(100.02, 100.04), MSPEC, dict(CM, entry_mode="ioc"), {}, T0)
    assert o["state"] == "sent" and o["entry_type"] == "IOC"                                             # the old design is one switch away


def test_maker_summary_and_live_states_everywhere():
    a = _mk_m(); OP.step(a, T0 + 40, Q(99.98, 100.0, T0 + 40), c=CM); OP._close(a, T0 + 100, 100.5, "tp", "x")
    b = _mk_m(); OP.step(b, T0 + 900, Q(100.10, 100.12, T0 + 900), c=CM); OP.step(b, T0 + 901, Q(100.11, 100.13, T0 + 901), c=CM); OP._close(b, T0 + 1000, 100.0, "stop", "x")
    sm = OP.summary({"a": a, "b": b})
    assert sm["maker"] == dict(n=2, filled_share=0.5, wait_s=40.0) and a["ret_bp"] == 50.0                 # maker entry: no entry fee in ret
    resting = _mk_m()
    assert "max_concurrent" in OP.compile_program("m3", ROW, Q(100.02, 100.04), MSPEC, dict(CM, max_concurrent=1), {"r": resting}, T0)["reject"]
    assert OP.gate(dict(closed=0), dict(go_live_gate=dict(min_closed=1, min_drag_bp=-5, min_mean_bp=5, max_blind_s=60, max_abort_share=0.1)), {"r": resting})["status"] == "insufficient"


def test_live_config_entry_mode_pinned():
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    assert c["entry_mode"] == "maker_then_taker" and c["maker_wait_s"] == 900 and "2026-10-22" in c["_note_entry_mode"]


def test_original_exit_mode_holds_bars_with_a_fixed_stop_only():
    c = dict(C, exit_mode="original", original_stop_pct=0.04, max_loss_per_trade_usd=1.0)
    p = mk(row=dict(ROW, rule={}), c=c)                                    # the ledger's validated rule is not needed
    assert p["state"] == "open" and p["exit_mode"] == "original" and p["rule"]["T"] == 4
    assert abs(p["stop"] - 100.01 * 0.96) < 1e-9 and abs(p["tp"] - 100.01 * 1.04) < 1e-9          # far take profit: the OTOCO needs both children
    assert {i["id"].split(":")[1] for i in p["intents"]} == {"entry", "stop", "tp"}
    assert abs(mk(row=dict(ROW, rule={}), c=dict(c, original_take_pct=0.2))["tp"] - 100.01 * 1.2) < 1e-9
    assert p["time_exit_at"] == pd.Timestamp("2026-10-22 02:15", tz="UTC").timestamp()
    assert "loss_at_stop" not in mk(c=dict(c, max_loss_per_trade_usd=0.5))["reject"]      # 4 % of $12 = $0.48 (no fee here) fits the $0.5 cap
    assert "loss_at_stop" in mk(c=dict(c, original_stop_pct=0.05, max_loss_per_trade_usd=0.5))["reject"]   # 5 %: $0.60, the cap decides
    assert "no_exit_rule" in mk(c=dict(c, original_stop_pct=None))["reject"]              # never a program without a resting stop


def test_fund_filter_and_defaults_unchanged():
    assert "fund_filter" in mk(row=dict(ROW, buckets=dict(fund="norm")), c=dict(C, require_fund="neg"))["reject"]
    assert mk(row=dict(ROW, buckets=dict(fund="neg")), c=dict(C, require_fund="neg"))["state"] == "open"
    p = mk(); assert p["exit_mode"] == "validated" and p["tp"] is not None                 # no switch set: the 2026-10-22 design


def test_original_mode_bracket_intent_reaches_the_executor():
    c = dict(C, exit_mode="original", original_stop_pct=0.2, max_loss_per_trade_usd=2.5)
    p = OP.compile_program("s1", dict(ROW, rule={}), Q(99.99, 100.01), dict(SPEC, tick=0.01), c, {}, T0)
    b = OP.bracket_intent(p)
    assert b is not None and b["take_trigger"] and b["stop_trigger"] and float(b["take_trigger"]) > float(b["price"]) > float(b["stop_trigger"])


def test_outbox_mode_is_shadow_unless_exactly_live(monkeypatch):
    assert OP.outbox_mode({}) == "shadow" and OP.outbox_mode(dict(outbox_mode="LIVE")) == "shadow" and OP.outbox_mode(dict(outbox_mode="live")) == "live"
    p = OP.compile_program("s1", ROW, Q(99.99, 100.01), dict(SPEC, tick=0.01), C, {}, T0)
    monkeypatch.setattr(OP, "cfg", lambda: {})
    assert OP.bracket_intent(p)["mode"] == "shadow" and OP.close_intent(dict(p, exit_leg="time", closed_at=T0))["mode"] == "shadow"
    monkeypatch.setattr(OP, "cfg", lambda: dict(outbox_mode="live"))
    assert OP.bracket_intent(p)["mode"] == "live" and OP.close_intent(dict(p, exit_leg="time", closed_at=T0))["mode"] == "live"


def test_pending_decisions_carry_a_recommendation():
    """Every open owner decision has an id, a group, a recommendation and its impact (the decision board renders those)."""
    D = json.load(open(os.path.join(SW, "config", "live_lighter.json"))).get("pending_decisions") or []
    assert all(d.get("id") and d.get("group") and d.get("rec") and d.get("impact") and d.get("q") for d in D)
    assert len({d["id"] for d in D}) == len(D)


def test_kai_decisions_2026_10_27_applied():
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    assert (c["exit_mode"], c["original_bars"], c["original_stop_pct"], c["max_concurrent"], c["capital_usd"]) == ("original", 4, 0.20, 6, 400.0)
    assert c["max_loss_per_trade_usd"] >= 12.0 * 0.20
    assert len(c["decided"]) >= 15 and all(d.get("applied") for d in c["decided"])
    p = OP.compile_program("k1", dict(ROW, buckets=dict(fund="neg")), Q(99.99, 100.01), dict(TSPEC, maker=0.0), dict(C, **{k: c[k] for k in ("exit_mode", "original_bars", "original_stop_pct", "original_take_pct", "require_fund", "max_loss_per_trade_usd")}), {}, T0)
    assert p["state"] in ("open", "sent", "resting") and abs(p["stop"] - 100.01 * 0.8) < 0.02
    q = OP.compile_program("k2", dict(ROW, buckets=dict(fund="norm")), Q(99.99, 100.01), TSPEC, dict(C, **{k: c[k] for k in ("exit_mode", "original_stop_pct")}, require_fund="neg"), {}, T0)
    assert "fund_filter" in q["reject"]


def test_kai_decisions_2026_10_30_applied():
    """owner 2026-10-30: funding filter off (shadow and live), extra coins in, no day stop in the shadow (live keeps $1)."""
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    assert c["require_fund"] is None and c["live"]["require_fund"] is None and c["daily_loss_usd"] is None and c["live"]["daily_loss_usd"] == 1.0
    assert {"BTC", "ETH", "SOL", "XRP", "DOGE", "SUI", "ZEC", "XMR", "HYPE"} <= set(c["symbols"])
    lost = {"l1": dict(state="closed", pnl_usd=-50.0, closed_at=T0 - 60, qty=0.0, entry=100.0)}
    assert "daily_loss" not in OP.compile_program("d1", ROW, Q(99.99, 100.01), TSPEC, dict(C, daily_loss_usd=None), lost, T0)["reject"]
    assert "daily_loss" in OP.compile_program("d2", ROW, Q(99.99, 100.01), TSPEC, dict(C, daily_loss_usd=1.0), lost, T0)["reject"]


def test_queued_signal_compiles_on_the_next_tick(monkeypatch, tmp_path):
    seen = []
    for k, v in (("STORE", tmp_path / "p.json"), ("FILLS", tmp_path / "f.jsonl"), ("OUTBOX", tmp_path / "o" / "b.jsonl")):
        monkeypatch.setattr(OP, k, str(v))
    monkeypatch.setattr(OP, "_PROGS", {}); monkeypatch.setattr(OP, "cfg", lambda: C); monkeypatch.setattr(OP, "_PENDING", {})
    monkeypatch.setattr(OP, "on_signal", lambda sid, row, quote, at=None, specs=None: seen.append((sid, quote)))
    OP.queue_signal("x1", dict(ROW, symbol="ZEC"), at=T0); OP.queue_signal("x2", dict(ROW, symbol="XMR"), at=T0 - 600)
    class Book:
        coins = ["SOL"]; lt = {}
        def add_coin(self, c): self.coins.append(c)
    class R: book = Book()
    r = R(); quote = lambda c: (lambda l: dict(l) if l else None)(r.book.lt.get(c))
    OP.tick(T0 + 1, quote)                                # no Lighter quote yet: ZEC tracked and kept waiting, XMR too old
    assert dict(seen) == {"x2": None} and "ZEC" in r.book.coins and list(OP._PENDING) == ["x1"]
    r.book.lt["ZEC"] = dict(bid=1.0, ask=1.1, ts=T0 + 2, mark=1.05)
    OP.tick(T0 + 2, quote)
    assert dict(seen)["x1"] == dict(bid=1.0, ask=1.1, ts=T0 + 2, mark=1.05) and not OP._PENDING


def test_stale_judge_quote_waits_for_a_fresh_book(monkeypatch):
    seen = []
    monkeypatch.setattr(OP, "cfg", lambda: C); monkeypatch.setattr(OP, "_PENDING", {})
    monkeypatch.setattr(OP, "on_signal", lambda sid, row, quote, at=None, specs=None: seen.append((sid, quote)))
    OP.signal_or_queue("f1", ROW, Q(99.99, 100.01), at=T0)                        # fresh: compiled at once, as before
    OP.signal_or_queue("s1", ROW, dict(Q(99.99, 100.01), ts=T0 - 30), at=T0)     # websocket dropped: queued, not rejected
    assert [s for s, _ in seen] == ["f1"] and list(OP._PENDING) == ["s1"]
    class Book:
        coins = ["SOL"]; lt = {"SOL": dict(bid=99.99, ask=100.01, ts=T0 - 30)}
        def add_coin(self, c): self.coins.append(c)
    class R: book = Book()
    r = R(); quote = lambda c: (lambda l: dict(l) if l else None)(r.book.lt.get(c))
    OP.tick(T0 + 1, quote)                                # the Book still holds the old quote: keep waiting
    assert list(OP._PENDING) == ["s1"] and len(seen) == 1
    r.book.lt["SOL"] = dict(bid=100.0, ask=100.02, ts=T0 + 3)
    OP.tick(T0 + 3, quote)                                # reconnected: compiled on the fresh quote
    assert seen[-1] == ("s1", dict(bid=100.0, ask=100.02, ts=T0 + 3)) and not OP._PENDING


def test_live_cap_three_shadow_six():
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    assert OP.max_concurrent(c) == 6 and OP.max_concurrent(dict(c, outbox_mode="live")) == 2 and OP.max_concurrent(dict(C, max_concurrent=2)) == 2   # $90: 2 live (2026-10-27)
    five = {f"o{i}": dict(state="open", qty=0.12, entry=100.0) for i in range(3)}
    assert "max_concurrent" not in OP.compile_program("s9", ROW, Q(99.99, 100.01), TSPEC, dict(C, max_concurrent=6, max_gross_usd=100), five, T0)["reject"]
    assert "max_concurrent" in OP.compile_program("s9", ROW, Q(99.99, 100.01), TSPEC, dict(C, max_concurrent=6, live_max_concurrent=3, outbox_mode="live", max_gross_usd=100), five, T0)["reject"]
    assert all(d["id"] != "live_slots_vs_account" for d in c["pending_decisions"]) and any(d["id"] == "live_slots_vs_account" for d in c["decided"])   # decided 10-27, new questions may be open



def test_live_90_sizing_used_only_when_live():
    c = json.load(open(os.path.join(SW, "config", "live_lighter.json")))
    L = c["live"]
    assert (L["capital_usd"], L["notional_usd"], L["max_concurrent"], L["daily_loss_usd"]) == (90.0, 10.0, 2, 1.0) and L["max_gross_usd"] <= 25
    assert OP.effective(c) is c and OP.effective(dict(c, outbox_mode="live"))["notional_usd"] == 10.0
    base = dict(C, exit_mode="original", original_stop_pct=0.20, original_take_pct=0.20, max_loss_per_trade_usd=3.0, notional_usd=12.0, live=L)
    sh = OP.compile_program("l1", dict(ROW, buckets=dict(fund="neg")), Q(99.99, 100.01), TSPEC, base, {}, T0)
    lv = OP.compile_program("l2", dict(ROW, buckets=dict(fund="neg")), Q(99.99, 100.01), dict(TSPEC, min_quote=10.0), dict(base, outbox_mode="live"), {}, T0)
    assert sh["qty"] * 100.01 >= 12.0 and 10.0 <= lv["qty"] * 100.01 < 11.0 and "loss_at_stop" not in lv["reject"]   # $10 x 20% = $2 < $2.2
    two = {f"o{i}": dict(state="open", qty=0.1, entry=100.0) for i in range(2)}
    assert "max_concurrent" in OP.compile_program("l3", dict(ROW, buckets=dict(fund="neg")), Q(99.99, 100.01), TSPEC, dict(base, outbox_mode="live"), two, T0)["reject"]
