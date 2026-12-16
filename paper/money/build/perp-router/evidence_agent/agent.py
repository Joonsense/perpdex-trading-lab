"""SWAN Evidence Agent — explainable autonomous practice-trading agent.
Loop: collect evidence -> score hypotheses -> decide (open / hold / close / skip) -> record PRACTICE trade + full reasoning trail.
NO real orders, keys or funds. Journal: journal/decisions.jsonl (append-only, each entry hashed and chained to the previous one)."""
import os, json, hashlib, argparse
from . import evidence as ev
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
J = os.environ.get("EVIDENCE_JOURNAL", f"{HERE}/journal/decisions.jsonl"); BOOK = J.replace("decisions.jsonl", "book.json")
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI", "ENA", "PUMP"]
RISK = dict(max_positions=3, risk_per_trade=0.005, stop=0.02, take=0.03, max_hold_h=24, equity=10_000.0)

def _last_hash():
    if not os.path.exists(J): return "genesis"
    lines = open(J).read().strip().splitlines(); return json.loads(lines[-1])["hash"] if lines else "genesis"
def record(entry):
    os.makedirs(os.path.dirname(J), exist_ok=True)
    entry["prev"] = _last_hash(); body = json.dumps(entry, sort_keys=True, default=str)
    entry["hash"] = hashlib.sha256(body.encode()).hexdigest()[:16]
    open(J, "a").write(json.dumps(entry, default=str) + "\n"); return entry
def load_book(): return json.load(open(BOOK)) if os.path.exists(BOOK) else dict(equity=RISK["equity"], open=[], closed=[])
def save_book(b): json.dump(b, open(BOOK, "w"), indent=1, default=str)

def hypotheses(c, m, liq, ext=None):
    """Return list of (name, direction, strength 0-1, cause->effect explanation, evidence keys). Directional only when evidence agrees."""
    H = []
    fa = m["funding_apr"]
    if abs(fa) > 0.30:
        d = -1 if fa > 0 else 1
        H.append(("crowded_funding", d, min(abs(fa) / 1.0, 1.0),
                  f"HL funding {fa:+.0%} APR -> {'longs' if fa>0 else 'shorts'} pay to stay crowded -> mean-reversion bias {'short' if d<0 else 'long'} (and carry earned).", ["funding_apr"]))
    if m["chg24h"] < -0.06 and c in liq["last"] and "OI 1h -" in liq["last"][c]["line"]:
        H.append(("liq_cascade_fade", 1, 0.7, f"Price {m['chg24h']:+.1%} in 24h with OI falling -> forced sellers flushed -> fade (backtest OOS PF 2.23, 75 trades).", ["chg24h", "liq_log"]))
    if m["chg24h"] > 0.08 and fa > 0.2:
        H.append(("blowoff_risk", -1, 0.4, f"+{m['chg24h']:.1%} 24h while funding {fa:+.0%} APR -> late longs paying up -> pullback risk.", ["chg24h", "funding_apr"]))
    return H

def decide(c, H):
    if not H: return "skip", 0, 0.0
    score = sum(h[1] * h[2] for h in H); conflict = len({h[1] for h in H if h[1]}) > 1
    if conflict or abs(score) < 0.5: return "skip", 0, score
    return "open", (1 if score > 0 else -1), score

def mark(book, mkt):
    """Close practice trades on stop / take / time; record outcome so cause -> effect is auditable."""
    still = []
    for p in book["open"]:
        m = mkt.get(p["coin"])
        if not m: still.append(p); continue
        r = p["side"] * (m["mark"] / p["entry"] - 1); age = (ev.dt.datetime.fromisoformat(ev.now()) - ev.dt.datetime.fromisoformat(p["opened"])).total_seconds() / 3600
        why = "stop" if r <= -RISK["stop"] else "take" if r >= RISK["take"] else "time" if age >= RISK["max_hold_h"] else None
        if why:
            pnl = p["notional"] * (r - 0.0009)   # 2 x 4.5bp taker
            book["equity"] += pnl; p.update(exit=m["mark"], closed=ev.now(), ret=r, pnl=pnl, exit_reason=why); book["closed"].append(p)
            record(dict(ts=ev.now(), kind="close", coin=p["coin"], trade_id=p["id"], exit_reason=why, ret=round(r, 5), pnl_usd=round(pnl, 2),
                        thesis_check=("thesis confirmed" if r > 0 else "thesis failed") + f": predicted {'up' if p['side']>0 else 'down'}, price moved {m['mark']/p['entry']-1:+.2%}",
                        evidence=dict(mark=m)))
        else: still.append(p)
    book["open"] = still

def run_once(coins=COINS, dry=False):
    mkt = ev.hl_market(coins); liq = ev.liq_signals(); arb = ev.funding_arb_state(); book = load_book(); mark(book, mkt); out = []
    for c in coins:
        if c not in mkt: continue
        H = hypotheses(c, mkt[c], liq); act, side, score = decide(c, H)
        if act == "open" and (len(book["open"]) >= RISK["max_positions"] or any(p["coin"] == c for p in book["open"])): act = "skip_limit"
        e = dict(ts=ev.now(), kind="decision", coin=c, action=act, side=side, score=round(score, 3),
                 hypotheses=[dict(name=h[0], dir=h[1], strength=round(h[2], 2), because=h[3], uses=h[4]) for h in H],
                 evidence=dict(market=mkt[c], liq_signal=liq["last"].get(c), funding_arb_sleeve=arb),
                 risk=RISK)
        if act == "open":
            notional = RISK["risk_per_trade"] * book["equity"] / RISK["stop"]
            p = dict(id=f"{c}-{ev.now()}", coin=c, side=side, entry=mkt[c]["mark"], notional=round(notional, 2), opened=ev.now(), thesis=[h[0] for h in H])
            book["open"].append(p); e["practice_trade"] = p
            e["plan"] = f"{'LONG' if side>0 else 'SHORT'} {c} ${notional:,.0f} practice; stop {RISK['stop']:.0%}, take {RISK['take']:.0%}, max {RISK['max_hold_h']}h. Invalidated if price moves {RISK['stop']:.0%} against."
        m = mkt[c]
        e["why"] = ("; ".join(h[3] for h in H) if H else
                    f"No edge: funding {m['funding_apr']:+.1%} APR (|x|<30%), 24h {m['chg24h']:+.1%}, no liq-cascade signal -> stay flat (doing nothing is a decision).")
        if act == "skip" and H: e["why"] += f" | net score {score:+.2f} below 0.5 or conflicting -> no trade."
        out.append(record(e) if not dry else e)
    save_book(book) if not dry else None
    return out, book

if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("--dry", action="store_true"); x = a.parse_args()
    out, book = run_once(dry=x.dry)
    for e in out: print(e["coin"], e["action"], e["score"], "|", e["why"][:160])
    print(f"practice equity ${book['equity']:,.2f} | open {len(book['open'])} | closed {len(book['closed'])}  (paper only)")
