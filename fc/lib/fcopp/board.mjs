// One judgment board (owner 2026-11-19 "한곳에서 제대로 데이터가 필터링된 것을 보고 싶다"): every strategy judgment from
// both paper systems in one table, same columns, same four statuses. Read only; the engines stay separate.
//   8749 fcopp (this repo, hourly): strategy verdicts, paper per detector, live EV buckets, discover cells, wallet follow.
//   8077 swan-farm (~/swan-farm, 1s and 1m): lab rigor (DSR), micro structure families, frequency families, paper bots.
// Statuses: real = passed its own strict bar (forward where that system requires it); promising = positive in sample or
// replay, waiting for more forward data; watching = forward record still too thin to say; rejected = failed its bar.
// boardRows() is pure so it can be tested without either server.

export const STATUS = ['real', 'promising', 'watching', 'rejected'];
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

// How much each explorer tried lately, so a stalled search is visible on the board (owner 2026-11-19 "다양한 전략을 계속
// 시도"). lab.evolution holds the running count of variants ever evaluated, one point per hourly cycle.
export const STALL_CYCLES = 6;
export function triesOf({ disc, lab, now = Date.now() } = {}) {
  const out = [];
  const ev = lab?.evolution || [];
  if (ev.length) {
    const last = ev[ev.length - 1], cut = last.ts - 86400;
    const base = [...ev].reverse().find((e) => e.ts <= cut) || ev[0];
    let flat = 0;
    for (let i = ev.length - 1; i > 0 && ev[i].evaluated === ev[i - 1].evaluated; i--) flat++;
    out.push({ src: '8077', name: '연구소 변이 (매시)', total: last.evaluated, d24: last.evaluated - base.evaluated, at: new Date(last.ts * 1000).toISOString(),
      stalled: flat >= STALL_CYCLES, line: flat >= STALL_CYCLES ? `${flat}주기 연속 새 변형 0개` : `최근 24시간 새 변형 ${last.evaluated - base.evaluated}개` });
  }
  // freq.py is a one shot study over a fixed window (1m bars to 2026-11-17, no launchd job), so its age is not a stall.
  for (const [name, b, once] of [['미시구조 (매일)', lab?.micro, false], ['고빈도 (1회 판별)', lab?.freq, true]]) {
    if (!b?.ts) continue;
    const total = (b.fams || []).reduce((a, f) => a + (f.cfgs || 0), 0) || b.trials || null;
    const age = (now / 1000 - b.ts) / 3600;
    const stalled = !once && age > 36;
    const day = new Date(b.ts * 1000 + 9 * 3600e3).toISOString().slice(5, 10);
    out.push({ src: '8077', name, total, d24: null, at: new Date(b.ts * 1000).toISOString(), stalled, once,
      line: stalled ? `${Math.round(age)}시간째 안 돎` : once ? `${day} 한 번 · ${b.line && /^설정/.test(b.line) ? b.line : `설정 ${total ?? '·'}개${b.line ? ` · ${b.line}` : ''}`}` : `설정 ${total ?? '·'}개 판정` });
  }
  if (disc?.ran_at) {
    const age = (now - Date.parse(disc.ran_at)) / 3.6e6;
    out.push({ src: '8749', name: '계속 찾기 (매일)', total: disc.search?.tested ?? null, d24: null, at: disc.ran_at, stalled: age > 36,
      line: age > 36 ? `${Math.round(age)}시간째 안 돎` : `묶음 ${disc.search?.tested ?? '·'}개 시험 · 통과 ${disc.search?.passing ?? 0}` });
  }
  return out;
}

// How far each live row is from its forward sample bar (owner 2026-11-19 "진행되고 있는 것이 맞나"). Estimate only:
// rate = forward trades per day, from the row's own start time when known (8077 bots), else from board snapshots kept
// by the API (hist: [{t, n: {key: fwd_n}}], oldest first). Target 20 for 8077 bots (lab promotion), 30 elsewhere.
export const rowKey = (r) => `${r.src}|${r.area}|${r.name}`;
const DAY = 86_400_000;
export function etaOf(r, hist = [], now = Date.now()) {
  if (r.status === 'rejected' || r.status === 'real') return null;
  if (r.fwd_n == null) {
    if (r.status !== 'promising') return null;
    if (r.wait) return { line: '실시간 자리 대기 (매시 :20)' };
    return r.nofwd === false ? { line: r.fwdWhere || '구제 봇 줄에서 기록' } : { line: '실시간 기록 없음', stuck: true };
  }
  const target = r.target || 30, n = r.fwd_n;
  if (n >= target) return { line: r.src === '8077' ? `${n}건 · 승격 기준 (3bp·PF 1.3) 미달, 계속 기록` : '기준 건수 도달, 판정 대기', days: 0 };
  let rate = null;
  if (r.since && now - r.since >= DAY / 2) rate = n / ((now - r.since) / DAY);
  else {
    const k = rowKey(r);
    const old = hist.find((h) => now - h.t <= 7 * DAY && now - h.t >= DAY / 2 && h.n?.[k] != null);
    if (!old) return { line: `${n}/${target}건 · 속도 재는 중` };
    rate = (n - old.n[k]) / ((now - old.t) / DAY);
  }
  if (!(rate > 0)) return { line: `${n}/${target}건 · 기록 늘지 않음`, stuck: true };
  const days = Math.ceil((target - n) / rate);
  return { line: `${n}/${target}건 · 약 ${days}일 (추정)`, days };
}

// Forward demotion (owner 2026-11-19 step 4): once 20 live trades are in and their mean after costs is below zero, the row is
// rejected no matter how good the replay looked. 8077 bots and 8749 paper rows already demote themselves.
export const FWD_DEMOTE_N = 20;
const fwdDown = (f) => (f?.n >= FWD_DEMOTE_N && f.excess_bps < 0 ? `앞으로 ${f.n}건 평균 ${r1(f.excess_bps)}bp, 강등` : '');

// Which micro families have a forward path, and where it shows (8077 lab rescue bots, or the 1s micro forward recorder
// var/farm/microfwd.json since farm 8899aff). Families not listed have no live recorder.
const MICRO_FWD = {
  g_vol: ['구제 봇 (변동성 중간 근사)', '구제 봇 줄에서 기록'],
  h_dvol_level: ['구제 봇 (같은 DVOL 칸 필터)', '구제 봇 줄에서 기록'],
  h_dvol_change: ['구제 봇 (같은 DVOL 방향 필터)', '구제 봇 줄에서 기록'],
  b_lead: ['미시 전진 기록기 (문턱 고정)', '미시 전진 줄에서 기록'],
  d_liq: ['미시 전진 기록기 (문턱 고정)', '미시 전진 줄에서 기록'],
};
const MFWD_STALE = 3 * 3_600_000;
export function boardRows({ ov, disc, fol, lab, labErr, mfwd, reasons = {}, hist = [], now = Date.now() } = {}) {
  const rows = [];
  const add = (o) => rows.push({ fwd_n: null, fwd_bps: null, lo_bps: null, why: '', ...o, net_bps: r1(o.net_bps), lo_bps: r1(o.lo_bps), fwd_bps: r1(o.fwd_bps) });
  const tl = (type) => ov?.labels?.type?.[type]?.ko || type;

  // ---- 8749 fcopp ----
  for (const [k, v] of Object.entries(ov?.verdicts || {})) {
    add({ src: '8749', area: '전략 판정', name: v.title?.ko || k, n: v.oos_n ?? null, net_bps: v.oos_bps, stage: '표본 밖',
      status: v.status === 'validated' ? 'real' : v.status === 'rejected' ? 'rejected' : 'watching', why: v.reason?.ko || '', link: '#/strategies' });
  }
  for (const [type, p] of Object.entries(ov?.paper || {})) {
    const fw = p.by_mode?.forward || {}, rp = p.by_mode?.replay || {};
    const fwn = fw.n || 0;
    let status = 'watching', why = `앞으로 ${fwn}건`;
    if (fwn < 30 && p.ci && p.ci[1] < 0) { status = 'rejected'; why = '과거 재생 전체가 비용 뒤 손실 (95% 상단 < 0)'; }
    else if (fwn >= 30 && fw.mean > 0) { status = 'promising'; why = '앞으로 평균 양수, 검증 기준은 전략 판정 칸'; }
    else if (fwn >= 30) { status = 'rejected'; why = '앞으로 30건 이상 평균 0 이하'; }
    add({ src: '8749', area: '페이퍼 (감지기별)', name: tl(type), n: rp.n ?? p.n, net_bps: rp.mean ?? p.mean, lo_bps: p.ci?.[0], stage: '재생+앞으로',
      fwd_n: fwn, fwd_bps: fw.mean, status, why, link: `#/paper?type=${type}` });
  }
  for (const e of ov?.ev?.rows || []) {
    const pos = (e.replay?.excess_bps ?? 0) > 0;
    const fd = fwdDown(e.forward);
    const status = fd ? 'rejected' : e.verdict === 'go' ? 'real' : e.verdict === 'watch' ? (pos ? 'promising' : 'watching') : 'rejected';
    add({ src: '8749', area: '실주문 기대값', name: `${tl(e.type)} · ${e.tier} · ${e.band}`, n: e.replay?.n ?? 0, net_bps: e.replay?.excess_bps,
      lo_bps: e.replay?.excess_lo5_bps, stage: '재생+앞으로', fwd_n: e.forward?.n || 0, fwd_bps: e.forward?.excess_bps, status,
      why: (fd ? [fd] : []).concat((e.why || []).map((w) => reasons[w]?.ko || w)).join(', '), link: '#/exec' });
  }
  // A narrower discover cell can hold exactly the same trades as a wider one (venue=bybit is the only venue for
  // spot_perp_real), which showed as two identical rows. Keep the first (shortest key) and name the twins in its why.
  const seen = new Map(), twins = new Map();
  const items = [...(disc?.items || [])].sort((a, b) => a.key.length - b.key.length).filter((it) => {
    const sig = [it.status, it.conf?.n ?? it.disc?.n, it.conf?.excess_bps, it.forward?.n, it.forward?.excess_bps, it.disc?.t].join('|');
    const first = seen.get(sig);
    if (first) { twins.set(first, [...(twins.get(first) || []), it.key]); return false; }
    seen.set(sig, it);
    return true;
  });
  for (const it of items) {
    const fd = fwdDown(it.forward);
    const status = fd || it.status === 'retired' ? 'rejected' : it.status === 'candidate' ? 'real' : 'promising';
    add({ src: '8749', area: '계속 찾기', name: it.key, n: it.conf?.n ?? it.disc?.n ?? null, net_bps: it.conf?.excess_bps, lo_bps: it.conf?.excess_lo5_bps,
      stage: '확인+앞으로', fwd_n: it.forward?.n || 0, fwd_bps: it.forward?.excess_bps, status, why: `${fd ? fd + ' · ' : ''}탐색 ${it.disc?.n ?? '·'}건 t ${it.disc?.t ?? '·'}${twins.has(it) ? ` · 같은 표본 ${twins.get(it).length}칸 합침 (${twins.get(it).join(', ')})` : ''}`, link: '#/exec' });
  }
  if (fol?.ready) {
    const s = fol.summary || {};
    const fv = (v) => (v === 'passes' ? 'real' : v === 'in_sample_only' ? 'promising' : v === 'loses' ? 'rejected' : 'watching');
    add({ src: '8749', area: '지갑 진입 따라가기', name: `기본 규칙 tp ${fol.rule.tp_bps} sl ${fol.rule.sl_bps} ${fol.rule.hold_min}분`, n: s.n, net_bps: s.mean, lo_bps: s.ci?.[0],
      stage: '표본 안', status: fv(fol.verdict), why: `비용 전 ${r1(s.gross_mean) ?? '·'}bp`, link: '#/follow' });
    for (const g of fol.by_regime || []) {
      add({ src: '8749', area: '지갑 진입 따라가기', name: `장세 ${g.regime === 'bull' ? '상승장' : '상승장 아님'}`, n: g.n, net_bps: g.mean, lo_bps: g.ci?.[0], stage: '표본 안',
        status: g.n ? fv(g.verdict) : 'watching', why: g.n ? '' : '이 장세 표본 0건', link: `#/follow?regime=${g.regime}` });
    }
    if (fol.forward) {
      const f = fol.forward, fs = f.summary || {};
      add({ src: '8749', area: '지갑 진입 따라가기', name: `잠근 규칙 tp ${f.rule.tp_bps} sl ${f.rule.sl_bps} ${f.rule.hold_min}분 ${f.filters?.regime && f.filters.regime !== 'all' ? f.filters.regime : ''} ${f.filters?.dir && f.filters.dir !== 'all' ? f.filters.dir : ''}`.trim(),
        n: 0, stage: '앞으로', fwd_n: fs.n || 0, fwd_bps: fs.mean, lo_bps: fs.ci?.[0], status: fv(f.verdict), why: `잠금 ${String(f.locked_at).slice(0, 10)}`, link: '#/follow' });
    }
  }

  // ---- 8077 swan-farm ----
  if (lab && !lab.missing) {
    const rg = lab.rigor;
    // A rigor pick is only "promising" while it can still collect forward trades. Active or promoted ones show up below as
    // paper bots (no double row); ones the lab itself rejected or retired are rejected here too (owner 2026-11-19: the board
    // listed lab rejected variants as 유망, so nothing ever moved them toward 검증). Since 4e79aba the lab gives such
    // picks a forward seat ("구제 전진"), after which they appear as bots.
    if (rg) for (const t of rg.top || []) {
      if (t.verdict !== 'real' && t.verdict !== 'maybe') continue;
      if (t.status === 'active' || t.status === 'promoted') continue;
      const gone = t.status === 'rejected' || t.status === 'retired';
      add({ src: '8077', area: '연구소 엄격 판정', name: t.label || t.vid, n: t.n, net_bps: t.avg_bps, lo_bps: null, stage: '과거',
        status: gone ? 'rejected' : t.verdict === 'real' ? 'real' : 'promising',
        why: `${gone ? (t.status === 'retired' ? '전진 기록에서 탈락 · ' : '연구소 과거 관문 탈락, 실시간 자리 대기 · ') : t.status === 'candidate' ? '실시간 자리 대기 · ' : ''}DSR ${t.dsr ?? '·'} · 비용 2배 ${r1(t.cost2_bps) ?? '·'}bp`, link: '/farm/#lab', wait: t.status === 'candidate' || t.status === 'rejected' });
    }
    for (const [area, blk] of [['미시구조 (1초)', lab.micro], ['고빈도 (1분)', lab.freq]]) {
      for (const f of blk?.fams || []) {
        const b = f.best || {};
        const fw = MICRO_FWD[f.fam];
        const fwdPath = fw ? ` · 실시간: ${fw[0]}` : f.maybe > 0 || f.real > 0 ? ' · 실시간 기록기 없음' : '';
        add({ src: '8077', area, name: f.name || f.fam, n: f.cfgs, net_bps: b.avg_bps ?? b.bp_trade, stage: '과거',
          status: f.real > 0 ? 'real' : f.maybe > 0 ? 'promising' : 'rejected', why: `설정 ${f.cfgs}개 · real ${f.real} · maybe ${f.maybe}${fwdPath}`, link: '/farm/#lab',
          nofwd: !fw, fwdWhere: fw?.[1] });
      }
    }
    for (const m of mfwd?.rows || []) {
      // 1s micro forward recorder: threshold frozen at lock time, only seconds after it count. Same lab rules (retire at 10
      // trades below zero, promote at 20 with 3bp PF 1.3 PSR 0.90).
      const dataAge = m.cursor ? now - m.cursor * 1000 : null;
      const stale = dataAge != null && dataAge > MFWD_STALE;
      add({ src: '8077', area: '미시 전진 (1초)', name: `${m.fam} ${m.cfg}`, n: 0, stage: '앞으로', fwd_n: m.n || 0, fwd_bps: m.avg_bps,
        status: m.status === 'retired' ? 'rejected' : (m.n || 0) < 20 ? 'watching' : 'promising',
        why: `${m.note || ''}${m.pf != null ? ` · PF ${m.pf}` : ''}${m.psr != null ? ` · PSR ${m.psr}` : ''}${stale ? ` · 1초 데이터 ${Math.round(dataAge / 3_600_000)}시간째 안 들어옴` : ''}`,
        link: '/farm/#lab', since: m.since ? m.since * 1000 : null, target: 20 });
    }
    for (const b of lab.bots || []) {
      if (b.status !== 'active') continue;
      const per = b.n ? (b.pnl_pct * 100) / b.n : null; // pnl_pct is % of the bot's size: per trade bps
      add({ src: '8077', area: '페이퍼 봇 (앞으로)', name: b.label || b.id, n: 0, stage: '앞으로', fwd_n: b.n || 0, fwd_bps: per,
        status: (b.n || 0) < 30 ? 'watching' : per > 0 ? 'promising' : 'rejected', why: `승률 ${b.win != null ? Math.round(b.win * 100) + '%' : '·'} · 누적 ${r1(b.pnl_pct)}%`, link: '/farm/#live',
        since: b.added ? b.added * 1000 : null, target: 20 });
    }
  }

  for (const r of rows) r.eta = etaOf(r, hist, now);
  const order = Object.fromEntries(STATUS.map((s, i) => [s, i]));
  rows.sort((a, b) => order[a.status] - order[b.status] || (b.fwd_bps ?? b.net_bps ?? -1e9) - (a.fwd_bps ?? a.net_bps ?? -1e9));
  const count = (src) => Object.fromEntries(STATUS.map((s) => [s, rows.filter((r) => (!src || r.src === src) && r.status === s).length]));
  return {
    rows, tries: triesOf({ disc, lab, now }), counts: { all: count(), '8749': count('8749'), '8077': count('8077') },
    sources: {
      '8749': { ok: !!ov, at: ov?.at || null, line: ov ? `검증 전략 ${ov.validated_strategies ?? 0} · 실주문 통과 ${Array.isArray(ov.live_go) ? ov.live_go.length : ov.live_go ?? 0}` : '읽기 실패' },
      '8077': { ok: !!lab && !lab.missing && !labErr, at: lab?.rigor?.ts ? new Date(lab.rigor.ts * 1000).toISOString() : null,
        line: labErr ? `8077 응답 없음 (${labErr})` : lab?.rigor?.line || (lab?.missing ? 'lab.db 없음' : '·') },
    },
  };
}
