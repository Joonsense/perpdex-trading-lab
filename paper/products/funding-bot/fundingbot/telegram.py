"""One-way channel posting via Telegram Bot API. DRY_RUN (default on) writes to out/ instead of sending."""
from __future__ import annotations
import os, time
from datetime import datetime, timezone
import requests


def dry_run() -> bool:
    return os.environ.get("DRY_RUN", "1") != "0"


def send(text, out_dir, tag="free", token=None, channel=None, now=None):
    """Returns dict(mode, path|message_id). Never DMs users: only posts to TELEGRAM_CHANNEL_ID."""
    now = now or time.time()
    if dry_run():
        os.makedirs(out_dir, exist_ok=True)
        p = os.path.join(out_dir, datetime.fromtimestamp(now, timezone.utc).strftime(f"%Y%m%dT%H%MZ_{tag}.txt"))
        with open(p, "w") as f:
            f.write(text)
        return dict(mode="dry_run", path=p)
    token = token or os.environ.get("TELEGRAM_BOT_TOKEN")
    channel = channel or os.environ.get("TELEGRAM_CHANNEL_ID")
    if not token or not channel:
        raise RuntimeError("TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID are required when DRY_RUN=0")
    r = requests.post(f"https://api.telegram.org/bot{token}/sendMessage", timeout=20,
                      data=dict(chat_id=channel, text=text, parse_mode="HTML", disable_web_page_preview="true"))
    j = r.json()
    if not j.get("ok"):
        raise RuntimeError(f"telegram error: {j.get('description')}")
    return dict(mode="sent", message_id=j["result"]["message_id"])
