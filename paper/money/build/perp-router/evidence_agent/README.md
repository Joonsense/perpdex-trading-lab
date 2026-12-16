# SWAN Evidence Agent

An autonomous agent that reads **perp-market evidence** (Hyperliquid funding, open interest, 24h move, a liquidation-cascade detector, a cross-venue funding-arb sleeve), forms explicit **hypotheses**, decides **open / skip**, and records **practice trades** with a **hash-chained reasoning trail**. Every closed trade is graded against its own thesis ("thesis confirmed / failed") so cause → effect is auditable. Paper only — no real funds, ever.


## Run
```bash
python -m evidence_agent.agent          # one decision round (writes journal)
python -m evidence_agent.agent --dry    # no writes
python -m evidence_agent.dashboard      # -> web/evidence.html
./run_evidence_agent.sh                 # hourly loop
pytest tests/test_evidence_agent.py
```
## Risk rules (user-definable in `agent.RISK`)
max 3 positions · 0.5% equity risk per trade · 2% stop · 3% take · 24h max hold · skip on conflicting hypotheses or |score| < 0.5.
