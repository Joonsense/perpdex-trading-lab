"""Validate alt coins for funding-arb sleeve. Same rule as paper loop (W=720,Hh=168,m=1.0). Per-coin sleeve, capital = alt cap."""
import os,numpy as np,pandas as pd,itertools,json,sys
import sim
V=["hyperliquid","lighter","dydx","aster"]; W,Hh,m=720,168,1.0
CAP=float(sys.argv[1]) if len(sys.argv)>1 else 1500   # USD capital per alt coin (cap)
OI=json.load(open("data/alt/oi.json"))
def depth(c): return 0.0013*OI[c]            # USD fillable ~10bp on HL, calibrated on SOL/XRP assumptions
def half(c): return 0.0005 if OI[c]>1e8 else 0.0008
SM=float(os.environ.get("SM","1"))
def legc(c,v,n): return n*(sim.TAKER[v]+SM*(half(c)*sim.SLIP_VMULT[v]+0.001*np.sqrt(n/(depth(c)*sim.DEPTH_VMULT[v]))))
def run(c):
    F={}
    for v in V:
        p=f"data/alt/{v}_{c}.pkl"
        if os.path.exists(p):
            s=pd.read_pickle(p); s.index=s.index.floor("h"); s=s[~s.index.duplicated()]
            if len(s)>2000: F[v]=s
    vs=list(F); start=max(F[v].index.min() for v in vs); end=min(F[v].index.max() for v in vs)
    H=pd.date_range(start,end,freq="1h"); R=pd.DataFrame({v:F[v].reindex(H).fillna(0) for v in vs})
    pairs=[(l,s) for l in vs for s in vs if l!=s]
    S=np.column_stack([R[s]-R[l] for l,s in pairs]); TR=pd.DataFrame(S).rolling(W,min_periods=W//2).mean().values
    px=pd.read_pickle(f"data/alt/px_{c}.pkl") if os.path.exists(f"data/alt/px_{c}.pkl") else None
    split=H[int(len(H)*0.7)]; out={}
    for nm,(a,b) in dict(IS=(H[0],split),OOS=(split,H[-1])).items():
        N=CAP*sim.DEFAULT["lev"]/2; eq=CAP; cur=None; ent=rot=0; peak=CAP; mdd=0; ref=None; lend=(1.05)**(1/8760)-1; base=CAP
        rt=np.array([2*(legc(c,l,N)+legc(c,s,N))/N for l,s in pairs]); tc=2/N
        for i,h in enumerate(H):
            if h<a or h>=b: continue
            base*=1+lend
            if cur is None: eq*=1+lend
            else:
                eq+=N*S[i,cur]
                if px is not None and h in px.index:
                    p=px[h]; ref=ref or p
                    if abs(p/ref-1)>0.20: eq-=1+0.2*N*rt[cur]/2; ref=p
            tr=TR[i]
            if np.isnan(tr).all(): continue
            tr=np.nan_to_num(tr,nan=-1); best=int(np.argmax(tr*Hh-m*rt/2))
            if cur is None:
                if tr[best]*Hh>m*(rt[best]+tc): cur=best; eq-=N*rt[best]/2+2; ent+=1; ref=None
            elif tr[cur]*Hh<-rt[cur]/2: eq-=N*rt[cur]/2+2; cur=None
            elif best!=cur and (tr[best]-tr[cur])*Hh>m*(rt[cur]/2+rt[best]/2+1/N): eq-=N*(rt[cur]+rt[best])/2+1; cur=best; rot+=1
            peak=max(peak,eq); mdd=min(mdd,eq/peak-1)
        if cur is not None: eq-=N*rt[cur]/2
        out[nm]=dict(ex=(eq-base)/CAP,ent=ent,rot=rot,mdd=mdd,days=(min(b,H[-1])-a).days)
    risk={}
    if px is not None:
        r=px.pct_change(); risk=dict(max1h=r.abs().max(),max24h=px.pct_change(24).abs().max())
    else: risk=dict(max1h=np.nan,max24h=np.nan)
    curp=pairs[int(np.nanargmax(np.nan_to_num(TR[-1],nan=-1)))]
    return dict(coin=c,venues="/".join(vs),IS_ex=out["IS"]["ex"],IS_ent=out["IS"]["ent"],IS_rot=out["IS"]["rot"],IS_mdd=out["IS"]["mdd"],
        OOS_ex=out["OOS"]["ex"],OOS_ent=out["OOS"]["ent"],OOS_rot=out["OOS"]["rot"],OOS_mdd=out["OOS"]["mdd"],OOS_days=out["OOS"]["days"],
        now_best=f"L:{curp[0]} S:{curp[1]}",nowTR_apr=np.nanmax(TR[-1])*8760,**risk)
rows=[run(c) for c in OI if os.path.exists(f"data/alt/hyperliquid_{c}.pkl")]
df=pd.DataFrame(rows); df["pass"]=(df.IS_ex>0)&(df.OOS_ex>0)&(df.OOS_mdd>-0.05)&(df.IS_mdd>-0.05)&(df.max1h.fillna(1)<0.30)
df.to_csv(f"results/alt_validate_cap{int(CAP)}.csv",index=False); pd.set_option("display.width",250); print(df.round(4).to_string())
