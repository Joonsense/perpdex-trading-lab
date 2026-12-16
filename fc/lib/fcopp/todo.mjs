// todo-1 (owner 2026-11-21 "직접해야하는 리스트도 거기에 보여주도록 / 가능한것들은 계속 하고있지?"):
// one deterministic list, no LLM: what only owner can do (keys, funding, money moves) and what runs by itself.
// Sources are files the loops already write: points_markets.json (farm readiness), vaults.json (paper parking),
// gates.json (live gate per venue pair, written by the hourly scan), exec.json (live mode + approval).
import { fp, readJ } from './store.mjs';
import { DIR_GATE, dirName } from './dirgate.mjs';

const usd = (x) => (x == null || !Number.isFinite(Number(x)) ? '·' : `$${Number(x).toFixed(2)}`);

// farmLiveReady why lines -> what owner does about each
function farmItem(w) {
  if (/no RH account keys/.test(w)) {
    const k = (w.match(/\(([^)]+)\)/) || [])[1] || 'fcvenue-lighter_rh-mainnet';
    return { key: 'farm_keys', area: '포인트 농사', what: `Lighter Robinhood Chain 계정 API 키를 키체인 "${k}" 에 넣기`, why: '실포인트 농사 주문에 필요 (키 이름만 확인, 값은 안 읽음)', unlocks: 'Lighter RH 포인트 실농사' };
  }
  if (/unfunded/.test(w)) {
    const m = w.match(/\$([\d.]+)\s*<\s*\$([\d.]+)/);
    return { key: 'farm_fund', area: '포인트 농사', what: `Robinhood Chain RH 계정에 USDG ${m ? `$${m[2]} 이상` : '입금'} (지금 ${m ? `$${m[1]}` : '·'})`, why: '자금 이동은 되돌릴 수 없어 운영자 만 함', unlocks: 'Lighter RH 포인트 실농사' };
  }
  if (/core/i.test(w) && /hedge|fund/i.test(w)) return { key: 'farm_hedge', area: '포인트 농사', what: 'Core 계정 헤지 자금 넣기', why: w, unlocks: 'Lighter RH 포인트 실농사' };
  return { key: `farm:${w.slice(0, 24)}`, area: '포인트 농사', what: w, why: '실농사 조건', unlocks: 'Lighter RH 포인트 실농사' };
}

// pure: build the list from already loaded files
export function buildTodo({ points = null, vaults = null, gates = null, exec = null, dir = null, now = Date.now(), fwd = { n: 30, days: 5 } } = {}) {
  const owner = [], auto = [];
  // 1. live gate entries: automatic once a pair passes; owner only if live mode lacks approval
  const mode = exec?.mode ?? 'off';
  const approved = !!(exec?.approved_by_owner && exec?.approved_at);
  if (mode !== 'live' || !approved) owner.push({ key: 'exec_live', area: '실거래', what: '실거래 모드 승인 (approved_by_owner)', why: `지금 ${mode}${approved ? '' : ', 승인 기록 없음'}`, unlocks: '검증 통과 쌍 자동 진입' });
  const rows = gates?.rows || [];
  const open = rows.filter((g) => g.on);
  auto.push({ key: 'exec_gate', area: '실거래', what: open.length ? `진입 가능 ${open.map((g) => String(g.pair).replace('|', '·')).join(', ')}: 기회 나면 자동 진입` : '통과한 쌍 없음: 통과하는 순간 자동 진입 (수동 진입 안 함)',
    state: mode === 'live' && approved ? 'on' : 'blocked',
    detail: rows.map((g) => `${String(g.pair).replace('|', '·')} ${g.on ? '통과' : g.basis === 'forward_only' ? `${g.n}/${fwd.n}건 ${g.days}/${fwd.days}일 ${g.realized_bps ?? '·'}bp` : `${g.n}건 ${g.days}일 ${g.realized_bps ?? '·'}bp`}`).join(' · ') || '게이트 기록 없음 (매시 스캔이 씀)',
    at: gates?.at ?? null });
  // 2. points farm: paper runs hourly; live needs the owner's keys and funds
  const live = points?.live;
  if (live && !live.ok) for (const w of live.why || []) owner.push(farmItem(w));
  auto.push({ key: 'farm_paper', area: '포인트 농사', what: live?.ok ? '실농사 준비됨' : '모의 농사 매시 계속 (실농사는 아래 운영자 항목 뒤)', state: points ? 'on' : 'missing',
    detail: live?.idle_programs?.length ? `다른 프로그램: ${live.idle_programs.join(', ')}` : '', at: points?.at ?? null });
  // 3. vault parking: paper only, real deposit moves money -> owner decides
  const ch = vaults?.choice || {};
  const picks = Object.values(ch).filter((c) => c?.pick && c.idle_usd > 0);
  if (picks.length) owner.push({ key: 'vault_park', area: '유휴 자금 주차', what: `실볼트 예치 결정: ${picks.map((c) => `${c.venue} 유휴 ${usd(c.idle_usd)} → ${c.pick.vault} (연 ${(c.pick.apr_eff * 100).toFixed(1)}%)`).join(', ')}`,
    why: '모의 장부만 돌고 실예치 경로는 없음. 자금 이동이라 운영자 결정 뒤 만든다', unlocks: '유휴 자금 실수익' });
  auto.push({ key: 'vault_paper', area: '유휴 자금 주차', what: '모의 볼트 장부 계속', state: vaults ? 'on' : 'missing',
    detail: vaults?.mark ? `평가 ${usd(vaults.mark.value_usd)} · 손익 ${usd(vaults.mark.pnl_usd)}` : '', at: vaults?.t ? new Date(vaults.t).toISOString() : null });
  // 4. directional strategies (swan-farm lab forward trades): pass -> live order path still to be built
  const drows = dir?.rows || [];
  const dpass = drows.filter((r) => r.on);
  if (dpass.length) owner.push({ key: 'dir_live', area: '방향 전략', what: `방향 전략 통과 ${dpass.map(dirName).join(', ')}: 세션에 "방향 실주문 연결" 지시`,
    why: '방향 전략 실주문 경로는 첫 통과 때 만든다 (1배·소액)', unlocks: '방향 전략 자동 진입' });
  auto.push({ key: 'dir_gate', area: '방향 전략', what: dpass.length ? `통과 ${dpass.length}개` : `통과 없음: 전진 ${DIR_GATE.n}건 이상·평균 플러스·t ${DIR_GATE.t} 이상이면 통과`,
    state: dir && !dir.error ? 'on' : 'missing',
    detail: drows.slice(0, 3).map((r) => `${dirName(r)} ${r.n}/${DIR_GATE.n}건 ${r.avg_bps ?? '·'}bp 승률 ${r.win_pct ?? '·'}% t ${r.t ?? '·'}`).join(' · ') || (dir?.error ?? '기록 없음'),
    at: dir?.at ?? null });
  return { at: new Date(now).toISOString(), owner, auto, mode, approved };
}

export function loadTodo(now = Date.now()) {
  return buildTodo({ points: readJ(fp('points_markets.json')), vaults: readJ(fp('vaults.json')), gates: readJ(fp('gates.json')), exec: readJ(fp('exec.json')), dir: readJ(fp('dirgate.json')), now });
}

// brief / TUI lines
export function todoLines(t) {
  if (!t) return [];
  return t.owner.length ? [`운영자 할 일 ${t.owner.length}`, ...t.owner.map((k, i) => `${i + 1}. ${k.what}`)] : ['운영자 할 일 없음'];
}
