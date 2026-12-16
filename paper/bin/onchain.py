#!/usr/bin/env python3
"""onchain: refresh / show the venue contract specs and book quality used by the PAPER engines (public read-only APIs).
  onchain.py refresh [--force]     specs.json (6h cache) + depth.json / depth.csv (10 min cache)
  onchain.py show [COIN]           print the spec grid for the watched coins
  onchain.py loop                  refresh every 10 minutes (launchd com.swan.paper.onchain)
"""
import argparse, os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
from onchain import specs as O  # noqa: E402

a = argparse.ArgumentParser(); a.add_argument("cmd", choices=["refresh", "show", "loop"]); a.add_argument("coin", nargs="?")
a.add_argument("--force", action="store_true"); a = a.parse_args()
if a.cmd == "loop":
    import time, traceback
    while True:
        try:
            sp = O.refresh_specs(); d = O.refresh_depth(sp)
            print(f"{d['at']} specs {sp['at']} depth rows {len(d['rows'])} errors {sp.get('errors') or d.get('errors') or '-'}", flush=True)
        except Exception:  # noqa: BLE001  a venue outage must not kill the loop
            traceback.print_exc()
        time.sleep(600 - time.time() % 600 + 5)
sp = O.refresh_specs(force=a.force)
if a.cmd == "refresh":
    d = O.refresh_depth(sp, force=a.force)
    print(f"specs {sp['at']} venues {', '.join(f'{v}:{len(x)}' for v, x in sp['venues'].items())} errors {sp.get('errors') or '-'}")
    print(f"depth {d['at']} rows {len(d['rows'])} errors {d.get('errors') or '-'}")
else:
    coins = [a.coin.upper()] if a.coin else O.WATCH
    print(f"{'venue':12}{'coin':6}{'tick':>10}{'lot':>10}{'min':>10}{'taker':>8}{'maker':>8}{'maxLev':>8}{'mmf':>8}{'liq':>7}")
    for c in coins:
        for v in O.VENUES:
            s = sp["venues"].get(v, {}).get(c)
            if not s: continue
            tick = s.get("tick") if s.get("tick_rule") != "hl" else "5sig"
            mn = f"${s['min_quote']:.0f}" if s.get("min_quote") else f"{s['min_base']}"
            print(f"{v:12}{c:6}{str(tick):>10}{s['step']:>10.6g}{mn:>10}{s['taker']*1e4:>7.2f}b{s['maker']*1e4:>7.2f}b{s['max_lev']:>8.0f}{s['mmf']*100:>7.2f}%{s['liq_fee']*100:>6.2f}%")
