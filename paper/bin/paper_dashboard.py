#!/usr/bin/env python3
"""SWAN PAPER dashboard server. 127.0.0.1 only, read-only (state files). PAPER ONLY: nothing here can trade.
  GET /          bin/dashboard.html, read from disk on every request
  GET /api/all   lib/dash/data.build(), module reloaded before each build
So page and data edits apply on the next refresh without restarting launchd com.swan.paper.dashboard.

One builder at a time (2026-10-25): after the reboot that day /api/all hung for good while / and 404 answered and the process
sat at 0 % CPU - a request blocked inside the build, and every later one queued behind it (concurrent importlib.reload share
the import lock). Now a single Builder runs the build; a request waits up to WAIT_S for a build it started, then answers with
the last finished payload if it is younger than STALE_S, else 503 with how long the build has been stuck (learn.health's
probe then alerts instead of timing out). A build running longer than DUMP_S writes every thread's Python stack to stderr
once (faulthandler, no signal, nothing paused), so the next hang shows where it stopped."""
from __future__ import annotations
import faulthandler, importlib, json, os, sys, threading, time, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
sys.path.insert(0, f"{SW}/lib")
PORT = int(os.environ.get("SWAN_DASH_PORT", "8062"))
PAGE = os.path.join(SW, "bin", "dashboard.html")
WAIT_S, STALE_S, DUMP_S, FRESH_S = 25.0, 300.0, 90.0, 5.0


def payload():
    import zoo.wallets, dash.data
    importlib.reload(zoo.wallets); importlib.reload(dash.data)
    return dash.data.build()


class Builder:
    """Runs build_fn on one thread; keeps the last finished body. start() is a no-op while a build runs."""
    def __init__(self, build_fn=payload, dump=lambda: faulthandler.dump_traceback(file=sys.stderr, all_threads=True), now=time.time):
        self.build_fn, self.dump, self.now = build_fn, dump, now
        self.lock = threading.Lock(); self.done = threading.Condition(self.lock)
        self.body = None; self.finished_at = None; self.error = None; self.started_at = None; self.dumped = False; self.gen = 0

    def _run(self):
        try: body, err = json.dumps(self.build_fn(), default=str, ensure_ascii=False).encode(), None
        except Exception: body, err = None, traceback.format_exc()   # noqa: BLE001
        with self.lock:
            if body is not None: self.body, self.finished_at = body, self.now()
            self.error, self.started_at = err, None; self.gen += 1; self.done.notify_all()

    def start(self) -> int:
        """Start a build unless one runs or the last finished under FRESH_S ago; returns the generation to wait past."""
        with self.lock:
            if self.started_at is None and (self.finished_at is None or self.now() - self.finished_at >= FRESH_S):
                self.started_at, self.dumped = self.now(), False
                threading.Thread(target=self._run, daemon=True).start()
            return self.gen if self.started_at is not None else self.gen - 1

    def get(self, wait: float = WAIT_S):
        """(code, body, note): the newest body within `wait`; 503 when there is none younger than STALE_S."""
        g = self.start()
        with self.lock:
            self.done.wait_for(lambda: self.gen > g, timeout=wait)
            running = None if self.started_at is None else self.now() - self.started_at
            if running is not None and running > DUMP_S and not self.dumped:
                self.dumped = True; self.dump()
            age = None if self.finished_at is None else self.now() - self.finished_at
            if self.body is not None and age is not None and age <= STALE_S:
                return 200, self.body, f"age {age:.0f}s" + (f", build running {running:.0f}s" if running is not None else "")
            why = f"build running {running:.0f}s" if running is not None else f"build failed: {(self.error or '').strip().splitlines()[-1:] or ['?']}"
            return 503, f"/api/all unavailable: {why}; last data {'none' if age is None else f'{age:.0f}s old'}".encode(), why


BUILDER = Builder()


class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ct, note=None):
        self.send_response(code); self.send_header("Content-Type", ct); self.send_header("Cache-Control", "no-store")
        if note: self.send_header("X-Swan-Data", note)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def do_GET(self):
        try:
            if self.path.startswith("/api/all"):
                code, body, note = BUILDER.get()
                self._send(code, body, "application/json; charset=utf-8" if code == 200 else "text/plain; charset=utf-8", note)
            elif self.path in ("/", "/index.html"):
                self._send(200, open(PAGE, "rb").read(), "text/html; charset=utf-8")
            else:
                self._send(404, b"not found", "text/plain")
        except (BrokenPipeError, ConnectionResetError):
            pass                                                     # the browser left mid-response (1.6 MB /api/all): nothing to tell it
        except Exception:  # noqa: BLE001
            try: self._send(500, traceback.format_exc().encode(), "text/plain; charset=utf-8")
            except (BrokenPipeError, ConnectionResetError): pass

    def log_message(self, *a): pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
