"""Static dashboard from the journal: python -m evidence_agent.dashboard -> web/evidence.html (also served at /evidence by server.py if routed)."""
import json, os, html
from .agent import J, load_book, HERE
def build(out=f"{HERE}/web/evidence.html"):
    rows = [json.loads(l) for l in open(J)] if os.path.exists(J) else []; b = load_book()
    dec = [r for r in rows if r["kind"] == "decision"]; cl = [r for r in rows if r["kind"] == "close"]
    wins = sum(1 for r in cl if r["pnl_usd"] > 0); acts = {}
    for r in dec: acts[r["action"]] = acts.get(r["action"], 0) + 1
    def tr(r):
        h = "<br>".join(html.escape(x["because"]) for x in r.get("hypotheses", [])) or html.escape(r.get("why", ""))
        return f"<tr><td>{r['ts'][5:16]}</td><td>{r['coin']}</td><td class='{r['action']}'>{r['action']}</td><td>{r['score']:+.2f}</td><td>{h}</td><td><code>{r['hash']}</code></td></tr>"
    def tc(r): return f"<tr><td>{r['ts'][5:16]}</td><td>{r['coin']}</td><td>{r['exit_reason']}</td><td>{r['ret']:+.2%}</td><td>${r['pnl_usd']:+.2f}</td><td>{html.escape(r['thesis_check'])}</td></tr>"
    page = f"""<!doctype html><meta charset=utf-8><title>SWAN Evidence Agent</title>
<style>body{{font:14px system-ui;background:#0b0f0c;color:#dfe;margin:24px}}table{{border-collapse:collapse;width:100%}}td,th{{border-bottom:1px solid #243;padding:6px;vertical-align:top}}.open{{color:#6f6}}.skip{{color:#889}}code{{color:#9ab}}.k{{display:inline-block;margin-right:24px;font-size:20px}}</style>
<h1>SWAN Evidence Agent — practice trades with a reasoning trail</h1><p>Paper only. Every decision is hash-chained in <code>journal/decisions.jsonl</code>.</p>
<div><span class=k>Equity ${b['equity']:,.2f}</span><span class=k>Open {len(b['open'])}</span><span class=k>Closed {len(cl)} (win {wins})</span><span class=k>Decisions {len(dec)} {acts}</span></div>
<h2>Closed practice trades (cause → effect)</h2><table><tr><th>time UTC</th><th>coin</th><th>exit</th><th>ret</th><th>PnL</th><th>thesis check</th></tr>{''.join(tc(r) for r in cl[::-1][:50])}</table>
<h2>Latest decisions</h2><table><tr><th>time UTC</th><th>coin</th><th>action</th><th>score</th><th>because</th><th>hash</th></tr>{''.join(tr(r) for r in dec[::-1][:80])}</table>"""
    open(out, "w").write(page); return out
if __name__ == "__main__": print(build())
