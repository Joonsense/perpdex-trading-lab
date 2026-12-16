# SWAN Funding Router (hackathon MVP)
Give a position (symbol, side, notional, hold days) → all-in cost ranking across 7 perp DEXs (funding + taker fees), delta-neutral hedge suggestion, risk score. Data layer = `../perp-funding-comparator/src/perpdata` (shared).
- `python agent.py ETH long 10000 7` — CLI
- `python server.py` → http://localhost:8787 (mint-green dashboard, `/api/route`, `/api/arbs`, `/api/status`, x402 `/paid/agent` 0.01 USDC)
- `adapters/` solana. Tests: `.venv/bin/pytest -q tests` (23).
Setup: `python3 -m venv .venv && .venv/bin/pip install eth-account pytest requests`
