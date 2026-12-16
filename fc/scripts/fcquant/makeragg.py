import json,glob,os,collections,math
S=os.path.expanduser('~/.perpdex-lab/fcopp/scalp')
fs=glob.glob(S+'/maker-2026-1*.jsonl')+glob.glob(S+'/*/maker-2026-1*.jsonl')
R=collections.defaultdict(list); P=collections.Counter(); days=collections.defaultdict(lambda:collections.defaultdict(float))
seen=set()
for f in fs:
  for l in open(f):
    try:r=json.loads(l)
    except:continue
    k=(r.get('venue'),r.get('coin'),r.get('ts_in'),r.get('side'))
    if r.get('status') not in('filled','miss'):continue
    fam=(r['cell'].split()[1] if r.get('cell','').startswith('scalp') else r.get('cell','?')[:6])
    g=(r['venue'],fam)
    if k in seen: continue
    seen.add(k); P[g]+=1
    if r['status']=='filled' and 'bps' in r:
      R[g].append(r['bps']); days[g][r['ts_in']//86400]+=r['bps']
print(f"{'venue':12}{'fam':6}{'posted':>8}{'fill%':>7}{'n':>6}{'mean':>8}{'t':>7}{'win%':>6}{'days+':>8}")
for g in sorted(P):
  x=R[g]; n=len(x)
  if n<20: continue
  m=sum(x)/n; sd=(sum((v-m)**2 for v in x)/(n-1))**.5
  d=days[g]; print(f"{g[0]:12}{g[1]:6}{P[g]:8}{100*n/P[g]:7.0f}{n:6}{m:8.1f}{m/sd*n**.5:7.2f}{100*sum(v>0 for v in x)/n:6.0f}{sum(v>0 for v in d.values()):5}/{len(d)}")
