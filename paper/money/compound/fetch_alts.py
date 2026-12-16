import time,requests,pandas as pd,json
from fetch_funding import S,START,END,dydx,aster
ALTS={"HYPE":24,"ZEC":90,"NEAR":10,"PUMP":45,"LIT":120,"ENA":29,"ZRO":60,"WLD":6,"VVV":69,"XPL":71,"STRK":104}
def hl(c):
    rows={};t=START*1000
    while True:
        d=requests.post("https://api.hyperliquid.xyz/info",json={"type":"fundingHistory","coin":c,"startTime":t},timeout=30).json()
        if not d: break
        for x in d: rows[pd.Timestamp(x["time"],unit="ms",tz="UTC").floor("h")]=float(x["fundingRate"])
        nt=d[-1]["time"]+1
        if len(d)<500 or nt<=t: break
        t=nt; time.sleep(0.15)
    return pd.Series(rows).sort_index()
def lighter(mid):
    B="https://mainnet.zklighter.elliot.ai/api/v1/fundings";rows={};t=START
    while t<END:
        e=min(t+30*86400,END)
        d=S.get(B,params=dict(market_id=mid,resolution="1h",start_timestamp=t,end_timestamp=e,count_back=1000),timeout=30).json()
        for x in d.get("fundings",[]):
            r=float(x["rate"])/100; rows[pd.Timestamp(x["timestamp"],unit="s",tz="UTC")]=r if x["direction"]=="long" else -r
        t=e; time.sleep(0.2)
    return pd.Series(rows,dtype=float).sort_index()
def candles(c):
    d=requests.post("https://api.hyperliquid.xyz/info",json={"type":"candleSnapshot","req":{"coin":c,"interval":"1h","startTime":START*1000,"endTime":END*1000}},timeout=30).json()
    return pd.Series({pd.Timestamp(x["t"],unit="ms",tz="UTC"):float(x["c"]) for x in d})
import os
for c,mid in ALTS.items():
    for v,fn in [("hyperliquid",lambda:hl(c)),("lighter",lambda:lighter(mid)),("dydx",lambda:dydx(c)),("aster",lambda:aster(c)),("px",lambda:candles(c))]:
        if os.path.exists(f"data/alt/{v}_{c}.pkl"): continue
        try:
            s=fn(); 
            if len(s)>0: s.to_pickle(f"data/alt/{v}_{c}.pkl")
            print(c,v,len(s),s.index.min() if len(s) else "",flush=True)
        except Exception as ex: print(c,v,"FAIL",str(ex)[:80],flush=True)
