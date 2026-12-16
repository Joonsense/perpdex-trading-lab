"""CLI agent: python agent.py ETH long 10000 7"""
import json, sys
from engine.core import route
a = sys.argv[1:] + ["ETH", "long", "10000", "7"][len(sys.argv) - 1:]
r = route(a[0], a[1], float(a[2]), float(a[3]))
if "error" in r: sys.exit(r["error"])
print(f"{r['symbol']} {r['side']} ${r['notional']:,.0f} x {r['holdDays']:g}d -> best {r['best']['venue']} total ${r['best']['totalUsd']:+.2f} "
      f"(funding {r['best']['fundingUsd']:+.2f}, fees {r['best']['feesUsd']:.2f}); saves ${r['savingVsHyperliquidUsd']} vs HL; risk {r['riskScore']}")
for c in r["ranking"]: print(f"  {c['venue']:12} {c['totalUsd']:+9.2f}")
if r["hedge"]: print("hedge:", json.dumps({k: r['hedge'][k] for k in ('longVenue', 'shortVenue', 'netAprPctAfterFees')}))
