import itertools, pandas as pd, sim
D=sim.Data(); rows=[]
def run(**k):
    a=sim.simulate(D,use_liq=False,end=sim.SPLIT,**k); b=sim.simulate(D,use_liq=False,start=sim.SPLIT,**k)
    sa,sb=sim.stats(a),sim.stats(b)
    return sa,sb,a["ev"],b["ev"],a["pnl"],b["pnl"]
base=[sim.stats(sim.simulate(D,use_liq=False,use_funding=False,end=sim.SPLIT))["ret"],sim.stats(sim.simulate(D,use_liq=False,use_funding=False,start=sim.SPLIT))["ret"]]
print("lend-only IS/OOS",base)
for W,Hh,m in itertools.product([72,168,336,720],[168,336,720],[1.0,1.25,1.5,2.0]):
    sa,sb,ea,eb,pa,pb=run(W=W,Hh=Hh,m=m)
    rows.append(dict(W=W,Hh=Hh,m=m,is_ret=sa["ret"],is_ex=sa["ret"]-base[0],is_ent=ea.get("enter",ea.get("enters")),is_rot=ea.get("rotations",ea.get("rotate")),oos_ret=sb["ret"],oos_ex=sb["ret"]-base[1],oos_ent=eb.get("enter",eb.get("enters")),oos_rot=eb.get("rotations",eb.get("rotate"))))
df=pd.DataFrame(rows); df.to_csv("results/loosen_grid.csv",index=False)
print(D.__class__, list(ea.keys()), list(pa.keys()))
print(df.sort_values("is_ex",ascending=False).to_string())
