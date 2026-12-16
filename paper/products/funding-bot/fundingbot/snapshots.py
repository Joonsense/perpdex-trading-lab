"""Hourly snapshot store. Free tier always publishes a snapshot that is >= DELAY minutes old."""
from __future__ import annotations
import json, os, time
from datetime import datetime, timezone

def _ts(path):
    return datetime.strptime(os.path.basename(path)[:13], "%Y%m%dT%H%M").replace(tzinfo=timezone.utc).timestamp()

def save(dirpath, rows, status, now=None):
    now = now or time.time()
    os.makedirs(dirpath, exist_ok=True)
    name = datetime.fromtimestamp(now, timezone.utc).strftime("%Y%m%dT%H%MZ") + ".json"
    p = os.path.join(dirpath, name)
    with open(p, "w") as f:
        json.dump(dict(taken_at=int(now), rows=rows, status=status), f)
    return p

def pick_delayed(dirpath, delay_min=60, tolerance_min=5, max_age_min=180, now=None):
    """Newest snapshot aged between (delay - tolerance) and max_age minutes, else None."""
    now = now or time.time()
    if not os.path.isdir(dirpath):
        return None
    ok = []
    for n in os.listdir(dirpath):
        if not n.endswith(".json"):
            continue
        try:
            age = (now - _ts(n)) / 60
        except ValueError:
            continue
        if delay_min - tolerance_min <= age <= max_age_min:
            ok.append((age, n))
    if not ok:
        return None
    with open(os.path.join(dirpath, min(ok)[1])) as f:
        return json.load(f)

def prune(dirpath, keep_days=7, now=None):
    now = now or time.time()
    for n in os.listdir(dirpath) if os.path.isdir(dirpath) else []:
        try:
            if now - _ts(n) > keep_days * 86400:
                os.remove(os.path.join(dirpath, n))
        except ValueError:
            pass
