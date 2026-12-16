// Balance refresh cadence (owner 2026-11-20 "잔고에 따라서 그리고 실시간 뭐에 따라서 적용하고 잔고도 보여지도록 ... 너무 자주 그러면
// 안 되니까 그런 것도 산출 고려"). Every venue's balance is read on its own clock, set by what it holds now:
//   open positions        1 h   (money is at risk, the size rule reads this balance)
//   funded non exec venue 3 h   (balance >= min_usd, no order path here, watch line is its only balance)
//   exec venue            6 h   (the hourly opportunity scan already reads its balance; the watch line is a cross check)
//   empty or blocked     12 h   (nothing to protect, only notice when funds arrive)
// The launchd watch job wakes every hour and runs only the venues that are due, so a quiet account costs 2 calls a day
// instead of 8. Numbers are agent proposed (2026-11-20), not tuned; changing one = new version.
export const BAL_CADENCE = Object.freeze({
  version: 'bal-1',
  open_h: 1,
  funded_h: 3,
  exec_h: 6,
  idle_h: 12,
  min_usd: 5,
  slack_h: 0.25,       // the job wakes on the hour; a venue due in the next 15 min runs now instead of an hour late
  exec: ['lighter', 'extended', 'hyperliquid'],
});

const H = 3_600_000;
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const hasPos = (p) => !!p && typeof p === 'object' && Object.values(p).some((x) => Number(x?.size ?? x?.qty ?? x) !== 0 && x != null);

// one venue: { equity, positions, status } → its state and cadence
export function cadenceFor(v, { venue, rule = BAL_CADENCE } = {}) {
  const exec = rule.exec.includes(venue);
  const eq = Number(v?.equity);
  if (hasPos(v?.positions)) return { state: 'open', exec, cadence_h: rule.open_h, why: '열린 포지션' };
  if (exec) return { state: 'exec', exec, cadence_h: rule.exec_h, why: '주문 거래소, 잔고는 매시 스캔이 읽음' };
  if (Number.isFinite(eq) && eq >= rule.min_usd && v?.status !== 'blocked') return { state: 'funded', exec, cadence_h: rule.funded_h, why: `잔고 $${rule.min_usd} 이상` };
  return { state: 'idle', exec, cadence_h: rule.idle_h, why: v?.status === 'blocked' ? '막힘 (키·입금 대기)' : '잔고 없음' };
}

// venues: realLedger().venues shape ({ equity, equity_at, equity_src, positions, watched_at, watch_status })
export function balancePlan(venues, { now = Date.now(), rule = BAL_CADENCE } = {}) {
  const rows = Object.entries(venues || {}).map(([venue, v]) => {
    const c = cadenceFor({ equity: v.equity, positions: v.positions, status: v.watch_status }, { venue, rule });
    const last = Date.parse(v.watched_at ?? v.equity_at ?? '');
    const next = Number.isFinite(last) ? last + c.cadence_h * H : now;
    const at = Date.parse(v.equity_at ?? '');
    return { venue, equity: v.equity ?? null, at: v.equity_at ?? null, src: v.equity_src ?? null, age_h: Number.isFinite(at) ? r1((now - at) / H) : null,
      ...c, next_at: new Date(next).toISOString(), due: next - rule.slack_h * H <= now };
  }).sort((a, b) => (b.equity ?? -1) - (a.equity ?? -1));
  const total = rows.reduce((a, r) => a + (Number.isFinite(Number(r.equity)) ? Number(r.equity) : 0), 0);
  const calls = rows.reduce((a, r) => a + 24 / r.cadence_h, 0);
  return { version: rule.version, rows, total_usd: Math.round(total * 100) / 100, funded: rows.filter((r) => Number(r.equity) >= rule.min_usd).length,
    calls_day: r1(calls), calls_day_flat3h: rows.length * 8, rule: { open_h: rule.open_h, funded_h: rule.funded_h, exec_h: rule.exec_h, idle_h: rule.idle_h, min_usd: rule.min_usd } };
}

// for the hourly watch job: last watch row per venue → which venues to read now. A venue with no row is due.
export function dueVenues(list, lastRows, { now = Date.now(), rule = BAL_CADENCE } = {}) {
  return list.filter((venue) => {
    const w = lastRows[venue];
    const last = Date.parse(w?.at ?? '');
    if (!Number.isFinite(last)) return true;
    const c = cadenceFor(w, { venue, rule });
    return last + c.cadence_h * H - rule.slack_h * H <= now;
  });
}
