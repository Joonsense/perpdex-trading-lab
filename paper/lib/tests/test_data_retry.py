import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest, requests
from micro_scalp import data as D


class R:
    def __init__(self, code, body=None): self.status_code, self.body = code, body
    def raise_for_status(self):
        if self.status_code >= 400: raise requests.HTTPError(str(self.status_code))
    def json(self): return self.body


def test_connection_reset_is_retried(monkeypatch):
    monkeypatch.setattr(D.time, "sleep", lambda s: None); n = []
    def fn():
        n.append(1)
        if len(n) == 1: raise requests.ConnectionError("Connection reset by peer")
        return R(200, {"ok": 1})
    assert D._retry(fn) == {"ok": 1} and len(n) == 2


def test_connection_errors_give_up_after_three(monkeypatch):
    monkeypatch.setattr(D.time, "sleep", lambda s: None); n = []
    def fn(): n.append(1); raise requests.Timeout("read timed out")
    with pytest.raises(requests.Timeout): D._retry(fn)
    assert len(n) == 3


def test_4xx_is_not_retried(monkeypatch):
    monkeypatch.setattr(D.time, "sleep", lambda s: None); n = []
    def fn(): n.append(1); return R(400)
    with pytest.raises(requests.HTTPError): D._retry(fn)
    assert len(n) == 1
