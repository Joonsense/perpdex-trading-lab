"""Shim: real code lives in <repo>/paper/lib/swanperp/venues.py (shared with compound_all)."""
import os as _os, sys as _sys
_lib = _os.path.abspath(_os.path.join(_os.path.dirname(__file__), "..", "..", "..", "lib"))
if _lib not in _sys.path:
    _sys.path.insert(0, _lib)
import swanperp.venues as _m  # noqa: E402
_sys.modules[__name__] = _m
