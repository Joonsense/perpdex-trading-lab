import numpy as np, pandas as pd, sim, glob
FH={}
for v in sim.VENUES:
    for c in sim.COINS: FH[(v,c)]=pd.read_pickle(f"data/live/{v}_{c}.pkl")
pairs=[(c,lv,sv) for c in sim.COINS for lv in sim.VENUES for sv in sim.VENUES if lv!=sv]
D=sim.Data.__new__(sim.Data); D.pairs=pairs
D.fee_pair=np.array([sim.TAKER[lv]+sim.TAKER[sv] for c,lv,sv in pairs]); D.base_pair=np.array([sim.BASE_SLIP[c]*(sim.SLIP_VMULT[lv]+sim.SLIP_VMULT[sv]) for c,lv,sv in pairs])
D.imp_pair=np.array([0.001*(1/np.sqrt(sim.DEPTH10[c]*sim.DEPTH_VMULT[lv])+1/np.sqrt(sim.DEPTH10[c]*sim.DEPTH_VMULT[sv])) for c,lv,sv in pairs])
P=dict(sim.DEFAULT); N=0.75*10000*2/2; rtv=D.rt(N,P); tc=2*P["transfer_usd"]/N
idx=pd.date_range(pd.Timestamp.now("UTC").floor("h")-pd.Timedelta(days=14),pd.Timestamp.now("UTC").floor("h")-pd.Timedelta(hours=1),freq="1h")
S=pd.DataFrame({p:(FH[(p[2],p[0])].reindex(pd.date_range(idx[0]-pd.Timedelta(hours=720),idx[-1],freq="1h")).fillna(0)-FH[(p[1],p[0])].reindex(pd.date_range(idx[0]-pd.Timedelta(hours=720),idx[-1],freq="1h")).fillna(0)) for p in pairs})
for W,Hh,m in [(720,336,2.0),(720,168,1.0),(336,168,2.0),(336,168,1.25),(168,168,2.0)]:
    TR=S.rolling(W,min_periods=W//2).mean().loc[idx].values
    ok=(TR*Hh > m*(rtv+tc)).any(axis=1); last=TR[-1]*Hh-m*(rtv+tc); b=int(np.argmax(last))
    print(W,Hh,m,"hours enter-eligible last14d:",ok.sum(),"/",len(idx),"| now best",pairs[b],f"edge {last[b]*1e4:.1f}bp")
