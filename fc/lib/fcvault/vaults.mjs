// Idle capital parking: compare the perp venue vaults (HLP, Lighter LLP, Extended XVS, Paradex LP) and keep a
// paper ledger that parks each venue's idle balance in the best vault after costs. Pure functions only; the network
// side is fetch.mjs, the CLI is scripts/fcvault/run.mjs. Paper only: nothing here moves money.
//
// Every return series here is already net of the vault's own fees (share price / vtoken price / pnl), so no extra
// profit share is deducted. What is deducted: moving money between venues, buying the access token (Lighter LIT),
// and the time money is locked (shown, and a hard filter via max_lockup_days).

export const DAY_MS = 86400e3;

// Facts checked against each venue's docs and API on 2026-11-19. est:true marks numbers that are estimates.
export const VAULTS = {
  xvs: { name: 'Extended XVS', venue: 'extended', lockup_days: 1, collateral_frac: 0.9, access: null,
    note: '예치분 90% 를 거래 담보로 계속 씀. 추가 수익(최대 6.08%)은 Knight 리그 이상만, 기본만 계산' },
  llp: { name: 'Lighter LLP', venue: 'lighter', lockup_days: 5 / 1440, collateral_frac: 0,
    access: { token: 'LIT', per_usd: 0.1, stake_apr: 0.06, unstake_days: 3 },
    note: '10 USDC 당 LIT 1개 스테이킹 필요 (LIT 가격 위험), LIT 해제 3일' },
  llp_h: { name: 'Lighter LLP + LIT 헤지', venue: 'lighter', lockup_days: 5 / 1440, collateral_frac: 0, series: 'llp',
    access: { token: 'LIT', per_usd: 0.1, stake_apr: 0.06, unstake_days: 3, hedge_lev: 3, est: true },
    note: 'LIT 스테이킹분만큼 Lighter LIT 무기한 숏 (증거금 3배 가정, 추정). 숏 펀딩 수취·지급 포함' },
  hlp: { name: 'Hyperliquid HLP', venue: 'hyperliquid', lockup_days: 4, collateral_frac: 0, access: null,
    note: '예치마다 4일 잠김' },
  pdx: { name: 'Paradex LP', venue: 'paradex', lockup_days: 1, collateral_frac: 0, access: null,
    note: '수익 배분은 vtoken 가격에 이미 반영' },
};

export const PARK = {
  horizon_days: 30,        // compare net gain over this hold
  max_lockup_days: 1,      // money must come back within a day when an opportunity is confirmed
  move_cost_usd: 2,        // est: withdraw + bridge one way between venues (Arbitrum USDC)
  reserve_min_usd: 10,     // always liquid on the venue
  reserve_frac: 0.2,       // or this share of the venue balance, whichever is larger
  switch_mult: 2,          // switch vaults only if the 30 day gain beats the switch cost this many times
  drop_alert: 0.01,
  max_risk_vol: 0.10,
  cross_venue: false,      // park only inside the venue: moving out empties that venue's trading balance. Others are shown      // skip options whose capital swings more than 10%/yr (unhedged LIT is about 25%)        // bad news: a parked vault index fell more than 1% since the last mark
};

const num = (x) => (x == null || x === '' ? null : Number(x));
const sortPts = (pts) => pts.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v) && p.v > 0).sort((a, b) => a.t - b.t);

// ---- parsers (API json -> {t ms, v index level}) ----

// HLP has no share price. Chain the step returns pnl change / previous account value (deposits move account value but
// not pnl, so this is the depositor return).
export function hlpIndex(hist) {
  const av = hist?.accountValueHistory || [], pnl = hist?.pnlHistory || [];
  const n = Math.min(av.length, pnl.length);
  const out = [];
  let v = 1;
  for (let i = 0; i < n; i++) {
    const t = Number(av[i][0]);
    if (i > 0) {
      const base = Number(av[i - 1][1]);
      if (base > 0) v *= 1 + (Number(pnl[i][1]) - Number(pnl[i - 1][1])) / base;
    }
    out.push({ t, v });
  }
  return sortPts(out.filter((p, i) => i > 0 || Number(av[0][1]) > 0));
}
export const llpIndex = (poolInfo) => sortPts((poolInfo?.share_prices || []).map((p) => ({ t: Number(p.timestamp) * 1000, v: Number(p.share_price) })));
export const pdxIndex = (res) => sortPts((res?.timestamps || []).map((t, i) => ({ t: Number(t), v: Number(res.data?.[i]) })));

// ---- stats ----

// Value at or before time t (last point not after t).
export function at(pts, t) { let r = null; for (const p of pts) { if (p.t <= t) r = p; else break; } return r; }

// Simple annualized return over the last `days` (uses the actual span found).
export function aprOver(pts, days) {
  if (pts.length < 2) return null;
  const last = pts[pts.length - 1], from = at(pts, last.t - days * DAY_MS) || pts[0];
  const span = (last.t - from.t) / DAY_MS;
  if (span < Math.min(days, 1) * 0.5) return null;
  return ((last.v / from.v) - 1) * 365 / span;
}
// Compounded annual return over the whole series (simple annualizing overstates long, early high yield histories).
export function cagr(pts) {
  if (pts.length < 2) return null;
  const span = (pts[pts.length - 1].t - pts[0].t) / DAY_MS;
  return span > 0 ? (pts[pts.length - 1].v / pts[0].v) ** (365 / span) - 1 : null;
}
export function maxDrawdown(pts) {
  let peak = -Infinity, mdd = 0;
  for (const p of pts) { peak = Math.max(peak, p.v); mdd = Math.min(mdd, p.v / peak - 1); }
  return mdd;
}
// Worst single step and the typical step length (series differ: LLP daily, Paradex weekly or 8h, HLP mixed).
export function worstStep(pts, sinceT = -Infinity) {
  let worst = 0, gaps = [];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].t < sinceT) continue;
    worst = Math.min(worst, pts[i].v / pts[i - 1].v - 1);
    gaps.push((pts[i].t - pts[i - 1].t) / DAY_MS);
  }
  gaps.sort((a, b) => a - b);
  return { worst, step_days: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null };
}
export function annVol(pts, sinceT = -Infinity) {
  const r = [], g = [];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].t < sinceT) continue;
    r.push(Math.log(pts[i].v / pts[i - 1].v)); g.push((pts[i].t - pts[i - 1].t) / DAY_MS);
  }
  if (r.length < 3) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  const step = g.reduce((a, b) => a + b, 0) / g.length;
  return sd * Math.sqrt(365 / step);
}

// One row of the comparison table. src: { pts, apr_30d?, apr_all?, mdd?, tvl, deposits_open, headline } where the
// headline numbers are used when a venue publishes no series (Extended).
export function vaultRow(key, src, now) {
  const cfg = VAULTS[key], pts = src?.pts || [];
  const since30 = now - 30 * DAY_MS;
  const row = {
    key, name: cfg.name, venue: cfg.venue, lockup_days: cfg.lockup_days, collateral_frac: cfg.collateral_frac,
    tvl_usd: num(src.tvl), deposits_open: src.deposits_open !== false,
    apr_7d: pts.length ? aprOver(pts, 7) : num(src.apr_7d),
    apr_30d: pts.length ? aprOver(pts, 30) : num(src.apr_30d),
    apr_90d: pts.length ? aprOver(pts, 90) : null,
    apr_all: pts.length ? cagr(pts) : num(src.apr_all),
    mdd_all: pts.length ? maxDrawdown(pts) : num(src.mdd_all),
    mdd_30d: pts.length ? maxDrawdown(pts.filter((p) => p.t >= since30)) : num(src.mdd_30d),
    ...(pts.length ? (() => { const w = worstStep(pts, since30 - 60 * DAY_MS); return { worst_step_90d: w.worst, step_days: w.step_days }; })() : { worst_step_90d: null, step_days: null }),
    vol_ann: pts.length ? annVol(pts, since30 - 60 * DAY_MS) : null,
    series_points: pts.length, last_t: pts.length ? pts[pts.length - 1].t : now, last_index: pts.length ? pts[pts.length - 1].v : null,
    headline_apr: num(src.headline_apr), note: cfg.note, extra: src.extra || null,
  };
  // Yield we would actually earn, conservative: the lower of 30 and 90 days (one hot month should not move money).
  // Extended: base APR only (the extra needs a league we do not have).
  const recent = [row.apr_30d, row.apr_90d].filter((x) => x != null);
  row.apr_use = key === 'xvs' ? num(src.base_apr) : (recent.length ? Math.min(...recent) : row.apr_all);
  return row;
}

// Effective yield and risk on the total capital the vault needs. LLP: per $1 in the vault also hold per_usd LIT
// (earns stake_apr, carries LIT price risk). The hedged variant also shorts that LIT on the Lighter perp, which adds
// margin capital (notional / hedge_lev) and the short side funding, and removes most of the LIT price risk.
export function effective(row, lit) {
  const a = VAULTS[row.key].access, vol = row.vol_ann ?? null;
  if (!a) return { apr_eff: row.apr_use, access_frac: 0, risk_vol: vol };
  if (!lit?.price) return { apr_eff: null, access_frac: null, risk_vol: null };
  const tok = a.per_usd * lit.price;                      // $ of LIT per $1 parked
  const margin = a.hedge_lev ? tok / a.hedge_lev : 0;
  const cap = 1 + tok + margin;
  const fund = a.hedge_lev ? tok * (lit.short_funding_apr ?? 0) : 0;
  const aprEff = row.apr_use == null ? null : (row.apr_use + tok * a.stake_apr + fund) / cap;
  const litPart = a.hedge_lev ? 0 : (tok / cap) * (lit.vol_ann ?? 0);
  const vaultPart = (1 / cap) * (vol ?? 0);
  return { apr_eff: aprEff, access_frac: tok + margin, risk_vol: Math.sqrt(litPart ** 2 + vaultPart ** 2) };
}

// Net $ over the horizon for parking `usd` from `fromVenue` in vault row r.
export function netFor(r, usd, fromVenue, lit, p = PARK) {
  const eff = effective(r, lit);
  const move = r.venue === fromVenue ? 0 : 2 * p.move_cost_usd;   // in and back out
  const gain = eff.apr_eff == null ? null : usd * eff.apr_eff * p.horizon_days / 365;
  const dailyUsd = eff.apr_eff == null ? null : usd * eff.apr_eff / 365;
  return {
    vault: r.key, from: fromVenue, usd, move_usd: move, gain_usd: gain, net_usd: gain == null ? null : gain - move,
    breakeven_days: move === 0 ? 0 : (dailyUsd > 0 ? move / dailyUsd : null),
    apr_eff: eff.apr_eff, access_frac: eff.access_frac, risk_vol: eff.risk_vol,
    eligible: r.deposits_open && r.lockup_days <= p.max_lockup_days && eff.apr_eff != null && !(eff.risk_vol > p.max_risk_vol)
      && (p.cross_venue || r.venue === fromVenue),
    why_not: !r.deposits_open ? '예치 닫힘' : !p.cross_venue && r.venue !== fromVenue ? '다른 거래소 (표시만)' : r.lockup_days > p.max_lockup_days ? `잠김 ${r.lockup_days}일 > ${p.max_lockup_days}일`
      : eff.apr_eff == null ? '수익률 없음' : eff.risk_vol > p.max_risk_vol ? `자금 변동 연 ${(eff.risk_vol * 100).toFixed(0)}% > ${(p.max_risk_vol * 100).toFixed(0)}%` : null,
  };
}

// Idle part of a venue balance (the rest stays liquid for trading).
export const idleOf = (bal, p = PARK) => Math.max(0, bal - Math.max(p.reserve_min_usd, bal * p.reserve_frac));

// Choice per venue: the best eligible net, but keep the current vault unless the new one wins by switch_mult x cost.
export function choose(rows, venueBal, lit, current = {}, p = PARK) {
  const out = {};
  for (const [venue, bal] of Object.entries(venueBal)) {
    const usd = idleOf(bal, p);
    const opts = rows.map((r) => netFor(r, usd, venue, lit, p)).sort((a, b) => (b.net_usd ?? -1e9) - (a.net_usd ?? -1e9));
    const ok = opts.filter((o) => o.eligible && o.net_usd > 0);
    let pick = ok[0] || null, reason = pick ? '수익 최고' : '맡길 곳 없음 (모두 비용 이하·잠김)';
    const cur = current[venue]?.vault;
    if (pick && cur && cur !== pick.vault) {
      const keep = opts.find((o) => o.vault === cur);
      const switchCost = 2 * p.move_cost_usd;
      if (keep?.eligible && keep.net_usd > 0 && pick.net_usd - keep.net_usd < p.switch_mult * switchCost) {
        reason = `유지 (${pick.vault} 이 ${(pick.net_usd - keep.net_usd).toFixed(2)}$ 더 낫지만 교체 기준 ${(p.switch_mult * switchCost).toFixed(2)}$ 미달)`;
        pick = keep;
      } else reason = `교체 ${cur} → ${pick.vault}`;
    }
    out[venue] = { venue, balance: bal, idle_usd: usd, pick, reason, options: opts };
  }
  return out;
}

// ---- paper ledger ----

export const newPark = (now) => ({ v: 1, started: now, positions: {}, closed: [], marks: [] });

// Index level for a vault at `now`. Extended has no public series: accrue the base APR on our own clock.
export function indexNow(key, rows, prevPos, now) {
  const r = rows.find((x) => x.key === key);
  if (!r) return null;
  if (r.last_index == null && key !== 'xvs') return null;
  if (key === 'xvs') {
    const last = prevPos?.last_index ?? 1, lastT = prevPos?.last_t ?? now;
    return { v: last * (1 + (r.apr_use || 0) * (now - lastT) / DAY_MS / 365), t: now };
  }
  return { v: r.last_index, t: r.last_t };
}

// One daily step: mark every open position, then apply the choice (open, keep, switch, resize). Returns alerts for
// bad news only. Resizing just restates usd at the new idle amount (paper: no move cost inside the same vault).
// Return on the whole capital of a position between two marks. Plain vaults: the index ratio. LLP variants: the
// capital is split vault 1 : LIT tok : margin m (per $1 in the vault, fixed at open); LIT earns stake_apr, moves with
// its price unless hedged, and the hedge adds the short funding on tok.
export function capitalReturn(pos, ixRatio, lit, dtDays) {
  const a = VAULTS[pos.vault]?.access;
  if (!a || !pos.split) return ixRatio - 1;
  const { tok, margin } = pos.split, cap = 1 + tok + margin;
  const litRet = a.hedge_lev ? 0 : (lit?.price && pos.last_lit ? lit.price / pos.last_lit - 1 : 0);
  const carry = tok * (a.stake_apr + (a.hedge_lev ? (lit?.short_funding_apr ?? 0) : 0)) * dtDays / 365;
  return ((ixRatio - 1) + tok * litRet + carry) / cap;
}

export function stepPark(book, rows, choice, now, p = PARK, lit = null) {
  const alerts = [], events = [];
  for (const [venue, pos] of Object.entries(book.positions)) {
    const ix = indexNow(pos.vault, rows, pos, now);
    if (!ix?.v) continue;
    const ret = capitalReturn(pos, ix.v / pos.last_index, lit, Math.max(0, now - (pos.marked ?? pos.opened)) / DAY_MS);
    if (ret <= -p.drop_alert) alerts.push(`${venue} ${pos.vault} 자금 ${(ret * 100).toFixed(2)}% (지난 기록 대비)`);
    pos.value_usd = pos.value_usd * (1 + ret);
    pos.last_index = ix.v; pos.last_t = ix.t; pos.marked = now;
    if (lit?.price) pos.last_lit = lit.price;
    const r = rows.find((x) => x.key === pos.vault);
    if (r && !r.deposits_open) alerts.push(`${pos.vault} 예치 닫힘`);
  }
  for (const [venue, c] of Object.entries(choice)) {
    const pos = book.positions[venue];
    if (pos && (!c.pick || c.pick.vault !== pos.vault)) {
      book.closed.push({ ...pos, closed: now, pnl_usd: pos.value_usd - pos.cost_usd - pos.move_paid });
      events.push(`${venue}: ${pos.vault} 회수 ${pos.value_usd.toFixed(2)}$`);
      delete book.positions[venue];
    }
    if (c.pick && !book.positions[venue]) {
      const ix = indexNow(c.pick.vault, rows, null, now);
      if (!ix?.v) continue;
      const a = VAULTS[c.pick.vault].access;
      const tok = a && lit?.price ? a.per_usd * lit.price : 0;
      book.positions[venue] = { venue, vault: c.pick.vault, opened: now, marked: now, cost_usd: c.idle_usd, value_usd: c.idle_usd,
        move_paid: c.pick.move_usd, entry_index: ix.v, last_index: ix.v, last_t: ix.t,
        ...(a ? { split: { tok, margin: a.hedge_lev ? tok / a.hedge_lev : 0 }, last_lit: lit?.price ?? null } : {}) };
      events.push(`${venue}: ${c.pick.vault} 에 ${c.idle_usd.toFixed(2)}$ 주차`);
    } else if (c.pick && Math.abs(book.positions[venue].cost_usd - c.idle_usd) > 0.5) {
      const ps = book.positions[venue], add = c.idle_usd - ps.value_usd;
      ps.cost_usd += add; ps.value_usd += add;
      events.push(`${venue}: ${ps.vault} 금액 조정 ${add >= 0 ? '+' : ''}${add.toFixed(2)}$`);
    }
  }
  const open = Object.values(book.positions);
  const mark = { t: now, value_usd: open.reduce((a, x) => a + x.value_usd, 0), cost_usd: open.reduce((a, x) => a + x.cost_usd, 0),
    pnl_usd: open.reduce((a, x) => a + x.value_usd - x.cost_usd - x.move_paid, 0) + book.closed.reduce((a, x) => a + x.pnl_usd, 0) };
  book.marks.push(mark);
  if (book.marks.length > 400) book.marks = book.marks.slice(-400);
  return { alerts, events, mark };
}

// ---- report ----
const pct = (x, d = 2) => (x == null ? '없음' : `${(x * 100).toFixed(d)}%`);
const usd = (x) => (x == null ? '없음' : `$${x >= 1e6 ? (x / 1e6).toFixed(1) + 'M' : x.toFixed(2)}`);
const days = (d) => (d < 0.01 ? `${Math.round(d * 1440)}분` : `${+d.toFixed(2)}일`);

function choiceMd(L, choice) {
  for (const c of Object.values(choice)) {
    L.push(`### ${c.venue}: 잔고 ${usd(c.balance)}, 유휴 ${usd(c.idle_usd)} → ${c.pick ? VAULTS[c.pick.vault].name : '주차 안 함'} (${c.reason})`, '');
    L.push('| 후보 | 실효 수익률 | 자금 변동 (연) | 30일 수익 | 이동 비용 | 순수익 | 본전 일수 | 가능 |', '|---|---|---|---|---|---|---|---|');
    for (const o of c.options) L.push(`| ${VAULTS[o.vault].name} | ${pct(o.apr_eff)} | ${o.risk_vol == null ? '미공개' : pct(o.risk_vol, 1)} | ${usd(o.gain_usd)} | ${usd(o.move_usd)} | ${usd(o.net_usd)} | ${o.breakeven_days == null ? '없음' : days(o.breakeven_days)} | ${o.eligible ? '가능' : o.why_not} |`);
    L.push('');
  }
}

export function reportMd(rep) {
  const L = [];
  L.push(`# 볼트 비교·유휴 자금 주차 (페이퍼) ${new Date(rep.t).toISOString().slice(0, 16)}Z`, '');
  L.push('| 볼트 | 거래소 | 쓸 수익률 | 30일 | 90일 | 전체 | 30일 최대 낙폭 | 전체 최대 낙폭 | 90일 최악 한 칸 | 잠김 | 담보 사용 | TVL |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rep.rows) {
    L.push(`| ${r.name} | ${r.venue} | ${pct(r.apr_use)} | ${pct(r.apr_30d)} | ${pct(r.apr_90d)} | ${pct(r.apr_all)} | ${pct(r.mdd_30d)} | ${pct(r.mdd_all)} | ${r.worst_step_90d == null ? '없음' : `${pct(r.worst_step_90d)} (${days(r.step_days)} 칸)`} | ${days(r.lockup_days)} | ${pct(r.collateral_frac, 0)} | ${usd(r.tvl_usd)} |`);
  }
  L.push('');
  if (rep.lit) L.push(`LIT 가격 $${rep.lit.price.toFixed(3)}, 90일 연 변동성 ${pct(rep.lit.vol_ann, 0)}, LIT 숏 펀딩 연 ${pct(rep.lit.short_funding_apr)} (7일 평균, 숏이 받으면 +). LLP 는 $1 당 LIT $${(0.1 * rep.lit.price).toFixed(3)} 어치를 같이 들고 있어야 한다.`, '');
  L.push(`## 거래소별 주차 판단 (보유 ${rep.park.horizon_days}일 기준, 이동 비용 편도 $${rep.park.move_cost_usd} 추정, 잠김 ${rep.park.max_lockup_days}일 이하, 자금 변동 연 ${pct(rep.park.max_risk_vol, 0)} 이하만)`, '');
  choiceMd(L, rep.choice);
  if (rep.scenario) {
    L.push(`## 규모 가정 (계획 place-1): ${Object.entries(rep.scenario.balances).map(([v, b]) => `${v} $${b}`).join(', ')}`, '');
    choiceMd(L, rep.scenario.choice);
  }
  if (rep.book) {
    L.push('## 페이퍼 주차 장부', '', '| 거래소 | 볼트 | 원금 | 현재 | 손익 | 시작 |', '|---|---|---|---|---|---|');
    for (const x of Object.values(rep.book.positions)) L.push(`| ${x.venue} | ${x.vault} | ${usd(x.cost_usd)} | ${usd(x.value_usd)} | ${usd(x.value_usd - x.cost_usd - x.move_paid)} | ${new Date(x.opened).toISOString().slice(0, 10)} |`);
    const m = rep.book.marks.at(-1);
    if (m) L.push('', `누적 손익 ${usd(m.pnl_usd)} (기록 ${rep.book.marks.length}회, 회수 ${rep.book.closed.length}건)`);
  }
  for (const e of rep.errors || []) L.push(`- 수집 실패: ${e}`);
  return L.join('\n') + '\n';
}
