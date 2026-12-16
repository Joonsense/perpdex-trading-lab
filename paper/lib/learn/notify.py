"""Phone alerts for paper plans (owner 2026-10-21). Messages are composed for plan events only (a request, an entry, an exit,
a void), never for "nothing happened" (memory: alert on news only). OBSERVATION ONLY.

owner 2026-10-21: ON, his personal Telegram, plan events only. config/notify.json {"enabled": true, "channel": "telegram",
"secrets_file": "~/.perpdex-lab/telegram.env"}. The token and chat id are read at send time from the environment
(SWAN_NOTIFY_TELEGRAM_TOKEN / SWAN_NOTIFY_TELEGRAM_CHAT) or else from that secrets file (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID),
never stored in this repo, a plist or a log. Every message is also written to state/bridge/outbox.jsonl (text, sent, error
type only); a failed send is kept there, never retried in a loop.
"""
from __future__ import annotations
import json, os, time, urllib.parse, urllib.request

LIVE = False
STATE_KO = {"pending": "진입 대기", "open": "진입", "losing": "평가손", "partial_exit": "부분 익절", "breakeven": "본전 손절로", "trailing": "추적 손절",
            "time_exit": "시간 청산", "stopped": "손절", "fully_exited": "청산 완료", "invalidated": "무효", "conflict": "충돌로 취소",
            "rejected": "탈락으로 취소", "emergency_exit": "비상 청산"}


def text(row: dict) -> str | None:
    if row["kind"] == "milestone": return row.get("text")          # lib/learn/readiness.py: a decision or bad news, composed there
    if row["kind"] == "request":
        r = row["request"]
        return f"[SWAN 모의] 새 플랜 (승인 필요 형식, 주문 없음)\n{r['summary']}\n근거: {', '.join(r['evidence']['strategies'] or [])} · 청산 {r['evidence']['exit_rule']}"
    if row["state"] in ("open", "time_exit", "stopped", "fully_exited", "emergency_exit") or row["kind"] == "withdraw":
        lg = row.get("last_log") or {}
        return f"[SWAN 모의] {row['id'][:8]} {STATE_KO.get(row['state'], row['state'])} · 실현 {row.get('realized_r')}R · {lg.get('reason', '')}"
    return None


def creds(cfg: dict) -> tuple:
    tok, chat = os.environ.get("SWAN_NOTIFY_TELEGRAM_TOKEN"), os.environ.get("SWAN_NOTIFY_TELEGRAM_CHAT")
    if tok and chat: return tok, chat
    kv = {}
    try:
        for line in open(os.path.expanduser(cfg.get("secrets_file") or "~/.perpdex-lab/telegram.env")):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1); kv.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except OSError:
        return None, None
    return kv.get("TELEGRAM_BOT_TOKEN"), kv.get("TELEGRAM_CHAT_ID")


def send(rows: list, sw: str) -> int:
    cfg = {}
    try: cfg = json.load(open(f"{sw}/config/notify.json"))
    except Exception: pass   # noqa: BLE001
    on = bool(cfg.get("enabled")); n = 0
    tok, chat = creds(cfg)
    with open(f"{sw}/state/bridge/outbox.jsonl", "a") as fh:
        for r in rows:
            m = text(r)
            if not m: continue
            sent, err = False, None
            if on and os.path.exists(os.environ.get("TG_REAL_ONLY_FILE") or os.path.expanduser("~/.config/tg-real-only")):   # real-only (owner 2026-12-06): mock alerts stay in the outbox only
                err = "muted (real-only)"
            elif on and cfg.get("channel") == "telegram" and tok and chat:
                data = urllib.parse.urlencode(dict(chat_id=chat, text=m)).encode()
                for attempt in (1, 2):                                     # one retry after 2 s (a reset happens), no loop
                    try:
                        rq = urllib.request.Request(f"https://api.telegram.org/bot{tok}/sendMessage", data=data, headers={"User-Agent": "swan-paper/1"})
                        urllib.request.urlopen(rq, timeout=10); sent = True; n += 1; err = None; break
                    except Exception as e:   # noqa: BLE001 - only the error type is kept: the URL holds the token
                        err = type(e).__name__
                        if attempt == 1: time.sleep(2)
            elif on: err = "채널 설정 또는 토큰 없음"
            fh.write(json.dumps(dict(at=time.time(), text=m, sent=sent, error=err, enabled=on), ensure_ascii=False) + "\n")
    return n
