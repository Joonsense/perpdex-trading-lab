"""Hourly entrypoint.
  python run.py                 # fetch -> save snapshot -> post 1h-delayed top 5 (DRY_RUN=1 default)
  python run.py --no-delay      # use the fresh snapshot (samples / testing only)
  python run.py --pro-preview   # also write a Pro-tier preview message to out/ (never sent)
Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID, DRY_RUN (default 1), WAITLIST_URL, DELAY_MINUTES (60),
     NOTIONAL_USD (10000), HOLD_HOURS (168), MIN_OI_USD (1000000)
"""
from __future__ import annotations
import json, os, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from fundingbot import rank, snapshots, telegram  # noqa: E402
from fundingbot.format import free_message, status_line  # noqa: E402
from fundingbot import pro  # noqa: E402


def cfg():
    return dict(notional_usd=float(os.environ.get("NOTIONAL_USD", 10_000)), hold_hours=int(os.environ.get("HOLD_HOURS", 168)),
                min_oi_usd=float(os.environ.get("MIN_OI_USD", 1_000_000)))


def main(argv):
    snap_dir, out_dir = os.path.join(HERE, "data", "snapshots"), os.path.join(HERE, "out")
    now = time.time()
    recs, status = rank.collect()
    rows = rank.rank(recs, cfg())
    snapshots.save(snap_dir, rows[:60], status, now)
    snapshots.prune(snap_dir)
    print(f"[{time.strftime('%F %T %Z')}] markets={len(recs)} rows={len(rows)} {status_line(status)}")
    delay = int(os.environ.get("DELAY_MINUTES", 60))
    if "--no-delay" in argv:
        snap, delay = dict(taken_at=int(now), rows=rows), 0
    else:
        snap = snapshots.pick_delayed(snap_dir, delay, now=now)
    if not snap:
        print("no snapshot old enough yet; free post skipped (first run)")
    else:
        msg = free_message(snap["rows"], snap["taken_at"], os.environ.get("WAITLIST_URL"), delayed_min=delay)
        print(json.dumps(telegram.send(msg, out_dir, "free", now=now)))
    if "--pro-preview" in argv:
        rule = pro.AlertRule(min_net_apr=float(os.environ.get("PRO_MIN_NET_APR", 15)), max_breakeven_h=72)
        p = os.path.join(out_dir, time.strftime("%Y%m%dT%H%MZ_pro_preview.txt", time.gmtime(now)))
        os.makedirs(out_dir, exist_ok=True)
        open(p, "w").write(pro.pro_alert(rows, rule))
        print(json.dumps(dict(mode="preview_only", path=p)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
