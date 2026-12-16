import test from 'node:test';
import assert from 'node:assert/strict';
import { strip, width, fit, clip, boardSort, jobRows, screen, TABS, ladderBox } from '../lib/fctui/render.mjs';
import { parseLaunchctl } from '../lib/fctui/data.mjs';

const now = Date.parse('2026-11-19T12:00:00Z');
const iso = (h) => new Date(now - h * 3600e3).toISOString();

const rows = [
  { status: 'watching', area: 'price_gap', name: 'extended>lighter BTC', net_bps: 12.5, n: 40, fwd_n: 3, why: '가격차 지켜봄', eta: { line: '남은 17건 · 약 6일' }, src: 'fcopp', stage: 'fwd' },
  { status: 'promising', area: 'breadth', name: '고점 근접 모멘텀', net_bps: 30.1, n: 120, fwd_n: 9, why: 'holdout', src: 'breadth' },
  { status: 'rejected', area: 'carry', name: '펀딩 캐리 ETH', net_bps: -4, n: 300, fwd_n: 0, why: '비용 미회수', src: 'carry' },
  { status: 'promising', area: 'micro', name: 'b_lead 아주 긴 이름이 붙은 전략 하나 두울 세엣 네엣 다섯 여섯 일곱 여덟 아홉 열', net_bps: 8, n: 60, fwd_n: 20, src: 'farm' },
];

const full = () => ({
  err: {}, now,
  board: { rows, counts: { all: { real: 0, promising: 2, watching: 1, rejected: 1 } }, sources: { lighter: { ok: true, line: '1분 전' }, extended: { ok: false, line: '4시간 늦음' } }, tries: [{ name: 'discover', total: 64, line: '발견 1', at: iso(2), stalled: false }] },
  desk: { ready: true, equity: { equity: 6998.75, realized: -1.25, unreal: 0.4, open: 2 }, curve: [{ equity: 7000 }, { equity: 6999 }, { equity: 6998.75 }], closed: 4, wins: 1, started_at: iso(30), last_at: iso(0.1),
    accounts: [{ venue: 'extended', chain: 'Arbitrum', asset: 'USDC', deposit: 3500, used: 100, free: 3400, realized: -1 }],
    positions: [{ c: 'BTC', type: 'price_gap', legs: [{ side: 'buy', venue: 'lighter' }, { side: 'sell', venue: 'extended' }], edge_bps: 11, unreal_bps: -2, unreal_usd: -0.2, opened_at: iso(1) }],
    feed: [{ at: iso(1), kind: 'open', c: 'BTC', type: 'price_gap', edge_bps: 11 }, { at: iso(3), kind: 'close', c: 'ETH', type: 'price_gap', pnl_usd: -0.5, reason: '손절' }],
    live: { ready: false, candidates: [], missing: [{ ko: '검증 통과 전략 없음' }] } },
  points: { summary: { net_usd: -0.1, funding_usd: 0.2, spread_usd: 0.3, volume_usd: 2000, boosted_oi_usd_h: 500, hours: 12, cost_per_k_boosted_h: 0.0123 }, pos: { sym: 'BTC', rh: 'long', core: 'short', notional: 1000, hours: 12, funding_usd: 0.2 }, programs: [{ name: 'Lighter RH', status: 'active', checked_on: '2026-11-19' }] },
  health: { sources: { lighter: { ok: true, lag_h: 0.1, last: iso(0.1) }, old: { retired: true } }, watch: { at: iso(0.5), loop: { fail_streak: 0 }, checks: [{ key: 'scan_age', label: '시간당 스캔 멈춤', ok: true, detail: '0.5시간 전', since: iso(5) }, { key: 'forward_fail', label: '펀딩 캐리 forward 연속 실패', ok: false, detail: '연속 2번: timeout', since: iso(1) }] } },
  carry: { status: { last_tick: iso(0.4), lag_min: 3, open: [] }, loop: { fail_streak: 0 }, metrics: { trades: { closed: 0 }, funnel: { all_pairs: 900, clean: 300, clean_8h_gt_cost: 20, prescreen: 5 }, signals: { accepted: 0, reasons: { cost_not_recovered_in_hold: 12, direction_run_short: 4, weird_new_reason: 1 } } } },
  venues: { at: iso(1), rows: [
    { venue: 'lighter', status: 'blocked', functional_ok: false, pass: 6, total: 11, at: iso(1), sym: 'ETH', note: null, checks: { auth: 'PASS', specs: 'PASS', market_roundtrip: 'BLOCKED', leverage: 'BLOCKED' },
      spec_diff: [{ sym: 'ETH', field: 'min_size', testnet: '0.005', mainnet: '0.002' }], blocked: [{ id: 'market_roundtrip', status: 'BLOCKED', note: 'API 키가 Maker Only 라 테이커 거래 불가 (code 62007) 아주 긴 설명이 이어집니다 아주 긴 설명이 이어집니다' }] },
    { venue: 'paradex', status: 'pass', functional_ok: true, pass: 11, total: 11, at: iso(2), sym: 'BTC-USD-PERP', note: null, checks: { auth: 'PASS' }, spec_diff: [], blocked: [] },
    { venue: 'variational', status: 'no_testnet', functional_ok: false, pass: 0, total: 11, at: iso(1), sym: null, note: '공개 테스트넷 없음', checks: {}, spec_diff: [], blocked: [] }] },
  jobs: parseLaunchctl('PID\tStatus\tLabel\n84139\t0\tcom.perpdexlab.fcresearch-terminal\n-\t1\tcom.perpdexlab.fcopp-discover\n'),
});
const st0 = (tab, extra = {}) => ({ tab, sel: 0, top: 0, open: false, filter: 'all', sort: 'status', q: '', search: false, auto: true, every: 15, rows: 20, msg: '', ...extra });

test('width counts Hangul as 2 columns and ignores ANSI', () => {
  assert.equal(width('abc'), 3);
  assert.equal(width('한글'), 4);
  assert.equal(width('\x1b[31m한a\x1b[0m'), 3);
});

test('fit pads or cuts to exactly w columns', () => {
  assert.equal(width(fit('한글', 7)), 7);
  assert.equal(fit('ab', 4, 'right'), '  ab');
  const cut = fit('가나다라마바사', 7);
  assert.equal(width(cut), 7);
  assert.ok(cut.includes('…'));
  assert.equal(fit('x', 0), '');
});

test('clip keeps ANSI codes and cuts visible width', () => {
  const s = clip('\x1b[31m가나다라\x1b[0m끝', 5);
  assert.ok(s.startsWith('\x1b[31m'));
  assert.ok(width(s) <= 5);
  assert.equal(strip(s), '가나');
});

test('parseLaunchctl: a pid hides the exit code, a missing label is not loaded', () => {
  const j = parseLaunchctl('123\t-15\tcom.perpdexlab.fcopp-scan\n-\t78\tcom.perpdexlab.fcopp-discover\n');
  const by = Object.fromEntries(j.map((x) => [x.label, x]));
  assert.deepEqual([by['com.perpdexlab.fcopp-scan'].pid, by['com.perpdexlab.fcopp-scan'].exit], [123, null]);
  assert.equal(by['com.perpdexlab.fcopp-discover'].exit, 78);
  assert.equal(by['com.perpdexlab.swan-farm-app'].loaded, false);
});

test('jobRows: resident without pid is bad, scheduled is bad only on nonzero exit', () => {
  const r = jobRows([
    { label: 'a', resident: true, pid: null, exit: 0, loaded: true },
    { label: 'b', resident: true, pid: 5, exit: null, loaded: true },
    { label: 'c', resident: false, pid: null, exit: 0, loaded: true },
    { label: 'd', resident: false, pid: null, exit: 1, loaded: true },
    { label: 'e', resident: false, pid: null, exit: null, loaded: false },
  ]);
  assert.deepEqual(r.map((x) => x.bad), [true, false, false, true, false]);
  assert.equal(r[4].state, '미로드');
  assert.equal(r[0].state, '죽음');
});

test('boardSort: filter, search and every sort', () => {
  const names = (st) => boardSort(rows, st0('board', st)).map((r) => r.name.slice(0, 6));
  assert.deepEqual(boardSort(rows, st0('board')).map((r) => r.status), ['promising', 'promising', 'watching', 'rejected']);
  assert.equal(boardSort(rows, st0('board', { filter: 'promising' })).length, 2);
  assert.equal(boardSort(rows, st0('board', { q: 'LIGHTER' })).length, 1);
  assert.equal(boardSort(rows, st0('board', { q: '미회수' }))[0].area, 'carry');
  assert.equal(names({ sort: 'net' })[0], '고점 근접 ');
  assert.equal(boardSort(rows, st0('board', { sort: 'n' }))[0].n, 300);
  assert.equal(boardSort(rows, st0('board', { sort: 'fwd' }))[0].fwd_n, 20);
  assert.ok(rows[0].status === 'watching', 'input not mutated');
});

for (const W of [80, 140]) {
  for (const t of TABS) {
    for (const [kind, mk] of [['full', full], ['empty', () => ({ err: {}, now })]]) {
      test(`screen ${t.id} ${kind} W${W}: exactly H lines, none wider than W`, () => {
        for (const st of [st0(t.id), st0(t.id, { open: true, sel: 3 })]) {
          const out = screen(mk(), st, W, 30);
          assert.equal(out.length, 30);
          for (const l of out) assert.ok(width(l) <= W, `${width(l)} > ${W}: ${strip(l)}`);
          assert.ok(!out.some((l) => strip(l).includes('화면 그리기 실패')), out.map(strip).join('\n'));
        }
      });
    }
  }
}

test('board detail opens on the selected row', () => {
  const out = screen(full(), st0('board', { open: true, sel: 0 }), 140, 30).map(strip).join('\n');
  assert.ok(out.includes('상세 · 고점 근접 모멘텀'));
});

test('api down banner shows when the API failed and no board was ever read', () => {
  const d = { err: { api: 'fetch failed' }, now };
  assert.ok(strip(screen(d, st0('home'), 100, 30).join('\n')).includes('8749 에 연결할 수 없습니다'));
  const d2 = { ...full(), err: { api: 'fetch failed' } };
  assert.ok(!strip(screen(d2, st0('home'), 100, 30).join('\n')).includes('8749 에 연결할 수 없습니다'));
});

test('watch alerts surface on the home tab', () => {
  const out = strip(screen(full(), st0('home'), 140, 40).join('\n'));
  assert.ok(out.includes('감시 경보 1'));
  assert.ok(out.includes('펀딩 캐리 forward 연속 실패'));
});

test('money puts the dollar sign before the amount', async () => {
  const { sgn } = await import('../lib/fctui/render.mjs');
  assert.equal(sgn(-0.1, 2, '$'), '-$0.10');
  assert.equal(sgn(1.5, 2, '$'), '+$1.50');
  assert.equal(sgn(3, 1, 'bp'), '+3.0bp');
});

test('ladderBox marks the current budget and explains rows below the minimum', () => {
  const p = { budget_usd: 100, idle_usd: 2, hub: 'Arbitrum', venues: [{ venue: 'extended', target_usd: 49 }, { venue: 'lighter', target_usd: 49 }],
    ladder: [{ budget_usd: 50, trade_usd: 7, ok: false, why: 'below_min_trade' }, { budget_usd: 100, trade_usd: 14, ok: true, excess_usd_day: 0.05, apy_pct: 19.21 }] };
  const out = ladderBox(p, 100).map(strip).join('\n');
  assert.match(out, /▶ 예산\s+\$100\s+거래 1건\s+\$14\s+초과 하루\s+\$0\.05\s+연\s+19\.2%/);
  assert.match(out, /최소 거래 미달/);
  assert.match(out, /extended \$49 · lighter \$49 · 대기 \$2 Arbitrum/);
  assert.match(ladderBox(null, 80).map(strip).join(''), /배치 계획 없음/);
});

test('check tab shows each pre-validation run, red on negative net, and scrolls', async () => {
  const { check } = await import('../lib/fctui/render.mjs');
  const d = { checks: [{ at: '2026-11-19', title: 'T', verdict: 'V', rule: 'R', items: [{ name: 'A', verdict: '기각', why: 'w', tables: [{ title: 't', cols: ['x', 'net'], rows: [['a', -1.5], ['b', 2]] }] }] }] };
  const st = {};
  const lines = check(d, st, 120).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  assert.ok(lines.some((l) => l.includes('기각') && l.includes('A')));
  assert.ok(lines.some((l) => /a\s+-1\.5/.test(l)));
  st.ctop = 2;
  assert.ok(check(d, st, 120).length < lines.length);
  assert.deepEqual(check({}, {}, 80).length, 1);
});

test('checks() reads runs/prevalid-*/summary.json newest first and skips broken ones', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { checks } = await import('../lib/fctui/data.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fctui-runs-'));
  for (const [n, body] of [['prevalid-2026-11-18', '{"at":"18"}'], ['prevalid-2026-11-19', '{"at":"19"}'], ['prevalid-bad', '{'], ['other', '{"at":"x"}']]) {
    fs.mkdirSync(path.join(dir, n)); fs.writeFileSync(path.join(dir, n, 'summary.json'), body);
  }
  assert.deepEqual(checks(dir).map((r) => r.at), ['19', '18']);
  assert.deepEqual(checks(path.join(dir, 'missing')), []);
});

test('check tab shows the F observation line from obs_prem.json', async () => {
  const { obsPrem } = await import('../lib/fctui/data.mjs');
  const { obsBlock } = await import('../lib/fctui/render.mjs');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fctui-obs-'));
  assert.equal(obsPrem(dir), null);
  assert.deepEqual(obsBlock(null, 80), []);
  fs.writeFileSync(path.join(dir, 'obs_prem.json'), JSON.stringify({
    coins: { BTC: { last_z: 2.4, pos: {} }, ETH: { last_z: -0.3 } }, recent: [],
    summary: { title: 'F 관찰', rule: '|z|>=2', research: { gross_bp: 9.75, gross_bp_lag1h: 7.65 }, last_step_at: 1000, trades: 3, gross_bp: 5.1, net_bp: 2.2, days: 2, day_t: 0.8, open: [{ coin: 'BTC', dir: 1, venue: 'lighter' }] } }));
  const o = obsPrem(dir);
  const txt = obsBlock(o, 100, 2000).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(txt, /관찰 전용/); assert.match(txt, /BTC 롱 lighter/); assert.match(txt, /BTC \+2\.4/); assert.match(txt, /ETH -0\.3/);
});

test('journal tab (8 일지): per book summary and recent rows from journal.db, scrolls, empty message', async () => {
  const { journalTab } = await import('../lib/fctui/render.mjs');
  const d = { journal: { file: '/x/journal.db', total: 12, summary: [{ ledger: 'fcopp_paper', strategy: 'price_gap', grp: '대조군', n: 5, open: 2, closed: 3, win_pct: 33.3, mean_bp: -4.2, mean_rp: -0.5 }],
    recent: [{ exit_at: '2026-11-19T10:00:00Z', entry_at: '2026-11-19T09:00:00Z', status: 'closed', ledger: 'fcgrid_forward', strategy: 'f', coin: 'BTC', venue: 'hyperliquid', pred_edge_bp: 10, exp_cost_bp: 5, exit_reason: 'SL', realized_bp: -20, memo: '슬리피지 큼' }] } };
  const lines = journalTab(d, {}, 140).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  assert.ok(lines.some((l) => l.includes('스냅샷') && l.includes('대조군') && l.includes('-4.2')));
  assert.ok(lines.some((l) => l.includes('그리드') && l.includes('SL') && l.includes('-20.0') && l.includes('슬리피지')));
  assert.equal(journalTab({}, {}, 80).length, 1);
  assert.ok(journalTab(d, { jtop: 2 }, 140).length < lines.length);
});

test('journal tab: why rows, tag counts, pending proposals, rejects', async () => {
  const { journalTab } = await import('../lib/fctui/render.mjs');
  const j = { file: '/x', total: 1, summary: [], recent: [],
    why: [{ exit_at: '2026-11-19T10:00:00Z', ledger: 'fcopp_live', strategy: 'price_gap', coin: 'ETH', reason: 'TP', realized_bp: 12, signal_bp: 20, fee_bp: -6, slip_bp: -2, funding_bp: 0, timing_bp: 0,
      pred_edge_bp: 15, exp_cost_bp: 8, entry_ctx: { vol_1h_bp: 4, spread_bps: 1.4, flags: [] }, signal: {}, mfe_bp: 25, mae_bp: -3, tags: ['SIGNAL_RIGHT', 'TP_EARLY'] }],
    tags: [{ tag: 'SIGNAL_RIGHT', n: 1, mean_bp: 12 }],
    proposals: { items: [{ status: '승인 대기', strategy: 'fcopp_paper/shock', rule: '조건 vol_1h_bp >= 300 일 때 제외', removed: { n: 5, mean_bp: -80 }, before: { mean_bp: -10 }, after: { pass: false, mean_bp: 15 } }, { status: '기각', strategy: 'x', rule: 'y', removed: {}, before: {}, after: {} }] },
    rejects: [{ reject_code: 'REJECT_SIZE:floor_over_cap', signal: { key: 'DOGE:extended>lighter' }, ctx: { at: '2026-11-19T10:00:00Z', detail: '하한 $27' } }] };
  const lines = journalTab({ journal: j }, {}, 200).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  const all = lines.join('\n');
  assert.match(all, /신호 \+20\.0 수수료 -6\.0/);
  assert.match(all, /원인: 신호 맞음 · 익절 이름/);
  assert.match(all, /필터 제안 승인 대기 1건/);
  assert.match(all, /vol_1h_bp >= 300/);
  assert.match(all, /REJECT_SIZE:floor_over_cap DOGE/);
});

test('venue tab: PASS counts, functional_ok list, blockers and spec diffs', () => {
  const out = strip(screen(full(), st0('venue'), 140, 40).join('\n'));
  assert.match(out, /functional_ok paradex/);
  assert.match(out, /lighter\s+blocked\s+6\/11/);
  assert.match(out, /Maker Only/);
  assert.match(out, /사양 차이 1: ETH min_size 0\.005→0\.002/);
  assert.match(out, /공개 테스트넷 없음/);
});

test('functionalFrom: functional_ok only when all 11 checks PASS', async () => {
  const { functionalFrom, CHECKS } = await import('../lib/venuecheck/state.mjs');
  const all = CHECKS.map((id) => ({ id, status: 'PASS' }));
  const fn = functionalFrom([
    { venue: 'a', status: 'pass', checks: all },
    { venue: 'b', status: 'blocked', checks: [...all.slice(1), { id: 'auth', status: 'BLOCKED' }] },
    { venue: 'c', status: 'pass', checks: all.slice(1) },
    { venue: 'd', status: 'no_keys', checks: [] },
  ], 'T');
  assert.deepEqual(Object.fromEntries(Object.entries(fn.venues).map(([k, v]) => [k, v.functional_ok])), { a: true, b: false, c: false, d: false });
  assert.equal(fn.venues.b.pass, 10);
});

test('real tab (0) shows real trades only, tab 9 carries tests, gaprec speed and cadence', async () => {
  const { realTab, basisLine } = await import('../lib/fctui/render.mjs');
  assert.ok(TABS.some((t) => t.key === '0' && t.id === 'real'));
  const basis = { strategy: 'price_gap', rule: 'exec-1', signal: { gap_bps: 30, net_bps: 14, min_net_bps: 10 }, quotes: [{ venue: 'extended', px: 100, side: 'long' }, { venue: 'lighter', px: 100.3, side: 'short' }], gate: { on: true, n: 25, realized_bps: 6 } };
  const real = { exec: { mode: 'off', stopped: true, blockers: ['exec.STOP 파일 있음'], exit_check: '매시 :20' },
    strategy: { open: [{ state: 'open', coin: 'ETH', long: { venue: 'extended' }, short: { venue: 'lighter' }, entry_net_bps: 14, held_h: 0.5, basis }], closed: [], totals: { entries: 1, realized_usd: 0 } },
    tests: [{ at: '2026-11-20T02:56:29Z', venue: 'extended', check: 'market_roundtrip', step: 'in', sym: 'ETH-USD', usd: 21.5, ok: true }],
    venues: { extended: { equity: 100.99, equity_src: 'mainnet_check', functional_ok: true, pass: 10, total: 11, nets: ['mainnet'] } }, equity_usd: 100.99,
    gaprec: { counts: { samples: 10, signals: 1, thin: 1, entries: 0 }, open: 0, variants: [{ k: 'tp2_4h', n: 3, mean: 1, median: 1, win: 66 }], speed: { need_faster: false, note: '익절 청산 3건, 20건부터 판정' } },
    cadence: [{ job: 'fcgap-rec', every: '10초마다 (상주)', what: 'x' }] };
  const txt = realTab({ real, now: Date.parse('2026-11-20T04:00:00Z') }, {}, 140).map(strip).join('\n');
  for (const s of ['STOP', 'exec.STOP 파일 있음', 'ETH', '비용 뺀 +14.0bp', '판정 통과 n 25', '$100.99']) assert.ok(txt.includes(s), s);
  for (const s of ['검사 주문 1건', 'market_roundtrip', '20건부터 판정', 'fcgap-rec']) assert.ok(!txt.includes(s), `tab 0 must not show ${s}`);
  const { venueTab } = await import('../lib/fctui/render.mjs');
  const v9 = venueTab({ real, venues: null, now: Date.parse('2026-11-20T04:00:00Z') }, {}, 140).map(strip).join('\n');
  for (const s of ['검사 주문 1건', 'market_roundtrip', '익절 2bp·4h', '20건부터 판정', 'fcgap-rec']) assert.ok(v9.includes(s), s);
  const sc = realTab({ real: { ...real, venues: { hyperliquid: { equity: 80.3, equity_src: 'scan' } } }, now: 0 }, {}, 140).map(strip).join('\n');
  assert.match(sc, /hyperliquid\s+\$80\.30[\s·]+스캔/);   // volume columns sit between the balance and the source
  assert.match(sc, /거래소 잔고 · 거래량/);
  assert.match(strip(basisLine(null)), /근거 기록 없음/);
  assert.match(strip(realTab({ real: null, err: { real: 'x' } }, {}, 80)[0]), /읽지 못했습니다/);
});

test('home: 지금 상태 and 돈 계산 boxes show balance, next candidate and capital math', async () => {
  const { nowBox, moneyBox } = await import('../lib/fctui/render.mjs');
  const d = full();
  d.real = { equity_usd: 276, exec: { mode: 'live' }, strategy: { totals: { entries: 0, realized_usd: 0 } } };
  d.board.rows = [...rows, { status: 'promising', area: 'discover', name: 'price_gap|clean|ge10|venue=extended>lighter', net_bps: 11, n: 31, eta: { line: '4/30건 · 약 12일 (추정)', days: 12 } }];
  d.chanceM = { quick: { main: 'tp5_h24', hours: 28, variants: [
    { id: 'tp5_h24', recheck: true, avg_conc: 18, trades_day: 52, day_bps: 31.3 },
    { id: 'tp10_h24', recheck: true, avg_conc: 20, trades_day: 48, day_bps: 36.1 },
    { id: 'blind', recheck: false, avg_conc: 30, trades_day: 90, day_bps: 90 }] } };
  const now = strip(nowBox(d, 120).join('\n'));
  assert.match(now, /잔고 \$276\.00/); assert.match(now, /검증 통과 전략 0개/);
  assert.match(now, /가격차 extended>lighter · 4\/30건/);
  const m = strip(moneyBox(d, 130).join('\n'));
  assert.match(m, /한쪽 자본 \$138/);
  assert.match(m, /tp5_h24.*\+31\.3bp.*\+\$0\.43.*\+\$1\.30/);
  assert.match(m, /tp10_h24.*\+36\.1bp/); assert.doesNotMatch(m, /blind/);
  assert.match(m, /tp5_h24.*\$7\.7 │/, 'per position $ = side / avg_conc');
  assert.doesNotMatch(m, /손절/, 'no control row, no stop loss note');
  for (const l of moneyBox(d, 130)) assert.ok(width(l) <= 130);
  // quick-2 aggressive rows: aggr_main starred, control tagged, slots and risk shown, narrow width drops bar and 3x
  d.chanceM.quick = { ...d.chanceM.quick, aggr_main: 'tp10_h48_wf_top4', fwd_from: '2026-11-20T15:00:00Z', fwd_hours: 5, variants: [
    ...d.chanceM.quick.variants,
    { id: 'tp10_h48_wf_top4', aggr: true, recheck: true, max_pos: 4, slots: 4, avg_conc: 3.2, day_bps: 41.4, worst_bps: -46.2, fwd: { n: 2 } },
    { id: 'tp10_h24_wf_top4_sl60', aggr: true, control: true, recheck: true, slots: 4, day_bps: -69.2, worst_bps: -141.9 }] };
  const a = strip(moneyBox(d, 130).join('\n'));
  assert.match(a, /공격★ tp10_h48_wf_top4\s+4칸\s+\+41\.4bp.*\+\$0\.57\s+\+\$1\.71\s+-46bp\s+\$34\.5/);
  assert.match(a, /대조\s+tp10_h24_wf_top4_sl60.*-69\.2bp/); assert.match(a, /손절\(대조\)/);
  assert.match(a, /11-20 15:00 UTC 뒤 5시간만으로 판정 · 전진 2건/);
  for (const w of [80, 130]) for (const l of moneyBox(d, w)) assert.ok(width(l) <= w, `${w}: ${strip(l)}`);
  const n80 = strip(moneyBox(d, 80).join('\n'));
  assert.match(n80, /tp10_h48_wf_top4\s+4칸\s+\+41\.4bp\s+\+\$0\.57\s+-46bp\s+\$34\.5 │/); assert.doesNotMatch(n80, /3x/);
  // quick-3 tiers in order and combined mixes
  d.chanceM.quick = { ...d.chanceM.quick, mix_main: 'mix_balanced', variants: [
    { id: 'tp10_h24_wf_top4_sl60', tier: 'control', control: true, aggr: true, slots: 4, day_bps: -69.2, worst_bps: -141.9 },
    { id: 'tp10_h48_wf_top2_sl200', tier: 'wide', aggr: true, slots: 2, day_bps: 26.7, worst_bps: -130.7 },
    { id: 'tp10_h48_wf_top1', tier: 'xaggr', aggr: true, slots: 1, day_bps: 52.5, worst_bps: -131.8 },
    { id: 'tp5_h24', tier: 'stable', avg_conc: 18, day_bps: 31.3, worst_bps: -29.1 },
    { id: 'blind', recheck: false, day_bps: 90 }],
    mixes: [{ id: 'mix_stable', name: '안정형', w: { a: 60, b: 40 }, day_bps: 34.4, worst_bps: -29.6 }, { id: 'mix_balanced', name: '균형형', w: { a: 30, b: 70 }, day_bps: 41.9, worst_bps: -39.6 }] };
  for (const w of [80, 130]) for (const l of moneyBox(d, w)) assert.ok(width(l) <= w, `${w}: ${strip(l)}`);
  const t = strip(moneyBox(d, 130).join('\n'));
  const at = (re) => t.search(re);
  assert.ok(at(/안정\s+tp5_h24/) < at(/초공\s+tp10_h48_wf_top1/) && at(/초공/) < at(/넓게\s+tp10_h48_wf_top2_sl200/) && at(/넓게/) < at(/대조\s+tp10_h24_wf_top4_sl60/), 'tier order');
  assert.doesNotMatch(t, /blind/);
  assert.match(t, /복합◆ 균형형 30·70\s+·\s+\+41\.9bp.*\+\$0\.58.*-40bp/); assert.match(t, /복합  안정형 60·40/);
});

test('home: KPI tiles and rounded cards stay inside the width', async () => {
  const { kpiTiles, card, bar } = await import('../lib/fctui/render.mjs');
  const d = full();
  d.real = { equity_usd: 276, exec: { mode: 'live' }, strategy: { totals: { entries: 0, realized_usd: 0 } } };
  d.chanceM = { quick: { main: 'tp5_h24', aggr_main: 'x', variants: [{ id: 'tp5_h24', day_bps: 31.3 }, { id: 'x', aggr: true, day_bps: 41.4 }] } };
  for (const w of [80, 130]) {
    const t = kpiTiles(d, w);
    for (const l of t) assert.ok(width(l) <= w, `${w}: ${strip(l)}`);
    const s = strip(t.join('\n'));
    assert.match(s, /잔고/); assert.match(s, /\$276\.00/); assert.match(s, /전략 실거래/); assert.match(s, /쌍 실거래/); assert.match(s, /운영/);
    assert.equal(t.length, w >= 100 ? 4 : 8);
  }
  const c = card('제목', ['한글 아주 긴 줄 '.repeat(20), 'x'], 40).map(strip);
  assert.ok(c.every((l) => width(l) === 40), c.join('\n'));
  assert.match(c[0], /^╭─ 제목 ─+╮$/); assert.match(c.at(-1), /^╰─+╯$/);
  assert.equal(strip(bar(10, 10, 4)), '████'); assert.equal(strip(bar(5, 10, 4)), '██  '); assert.equal(width(strip(bar(NaN, 10, 4))), 4);
});

test('home: conclusion line first, dir card shows sides, signals and the window; money tab scrolls', async () => {
  const { home, verdictLine, dirBox, dirSignals, moneyTab } = await import('../lib/fctui/render.mjs');
  const now = Date.parse('2026-11-21T12:00:00Z');
  const d = full(); d.now = now;
  d.dir = { mode: { mode: 'live' }, eff: { mode: 'live', held: null },
    book: { open: {}, used: {}, days: {} }, stats: { closes: 0, pnl_usd: 0 }, steps: [{ at: now - 1200e3, kind: 'step' }],
    lim: { max_age_h: 12, stop_bps: 300, trail_act_bps: 400, trail_bps: 200, min_usd: 11, max_usd: 25, max_day_loss_pct: 0.03 },
    fam: { family: 'tsmom', tf: '1h', coins: ['BTC', 'ETH', 'XRP'], on: true,
      sides: { '-1': { on: true, n: 33, avg_bps: 158.5, t: 3.13, win_pct: 58, recent_avg_bps: 335 }, '1': { on: false, n: 23, avg_bps: -94.2, t: -4.41, win_pct: 17, why: 'mean -94.2bp <= 0, t -4.41 < 2' } },
      signals: { BTC: { side: -1, ts_in: now / 1000 - 13 * 3600, entry: 61739 }, ETH: { side: 0 }, XRP: { side: 1, ts_in: now / 1000 - 3600, entry: 0.905 } } } };
  const sig = Object.fromEntries(dirSignals(d.dir, now).map((x) => [x.coin, x.tone]));
  assert.deepEqual(sig, { BTC: 'miss', ETH: 'none', XRP: 'off' });
  const v = strip(verdictLine(d));
  assert.match(v, /실제 돈/); assert.match(v, /숏 승격됨/); assert.match(v, /포지션 없음/); assert.match(v, /BTC 숏 13h 지나 놓침/);
  d.dir.fam.signals.BTC.ts_in = now / 1000 - 2 * 3600;
  assert.match(strip(verdictLine(d)), /BTC 숏 다음 정각 진입/);
  d.dir.book.open.BTC = { coin: 'BTC', side: -1, px: 61739, at: now - 2 * 3600e3, peak_bps: 450 };
  d.dir.cells = [{ id: 'tsmom L72 th2 none H72 S8 S', side: -1, live: true, validated: true, oos: { n: 40, avg_bps: 90, t: 2.4 }, fwd_n: 3, open: [{ coin: 'BTC' }] },
    { id: 'tsmom L168 th1 btc H72 S8 L', side: 1, live: false, validated: false, why: 'OOS t 0.55 < 2', oos: { n: 120, avg_bps: 20, t: 0.55 }, fwd_n: 0, open: [] }];
  const b = strip(dirBox(d, 140).join('\n'));
  assert.match(b, /트레일 켜짐/); assert.match(b, /보유 중 숏/); assert.match(b, /● 승격/); assert.match(b, /○ 검증중/); assert.match(b, /OOS t 0.55/);
  for (const w of [80, 140]) for (const l of dirBox(d, w)) assert.ok(width(l) <= w, `${w}: ${strip(l)}`);
  assert.match(strip(home(d, {}, 140)[0]), /^결론 /);
  assert.match(strip(verdictLine({ err: {} })), /방향 실거래 정보 없음/);
  const st = { mtop: 999 }; const m = moneyTab(d, st, 140);
  assert.ok(m.length >= 5 && st.mtop > 0);
});

test('parseLaunchctl: an unknown fc job under the prefix still shows', async () => {
  const { JOBS } = await import('../lib/fctui/data.mjs');
  const j = parseLaunchctl('-\t0\tcom.perpdexlab.fcnewthing\n-\t0\tcom.other.x\n', JOBS);
  const x = j.find((r) => r.label === 'com.perpdexlab.fcnewthing');
  assert.ok(x && x.what.includes('목록에 없음'));
  assert.ok(!j.find((r) => r.label === 'com.other.x'));
  assert.equal(j.length, JOBS.length + 1);
});

test('pauseBanner: red bar on every tab while a STOP file exists, nothing when none (owner 12-07)', async () => {
  const { pauseBanner, header } = await import('../lib/fctui/render.mjs');
  const now = Date.parse('2026-12-07T10:00:00Z');
  assert.deepEqual(pauseBanner([], now, 120), []);
  const ps = [{ k: 'scalp', at: now - 90 * 60000, note: 'rotate' }, { k: 'vf-4', at: now - 30 * 60000, note: '' }];
  const [l] = pauseBanner(ps, now, 120);
  assert.match(l, /\x1b\[1;97;41m/);
  assert.match(l, /실거래 정지 중 · scalp·vf-4 · .* \(1시간 30분\) · 새 진입 없음 · 재개 = STOP 파일 삭제 · rotate/);
  const st = { tab: 'real', auto: true, every: 15 };
  const base = { now, err: {} };
  assert.equal(header(st, { ...base, paused: ps }, 140).length, 3);
  assert.match(header(st, { ...base, paused: ps }, 140)[0], /실거래 정지/);
  assert.equal(header(st, { ...base, paused: [] }, 140).length, 2);
  assert.match(header(st, { ...base, paused: [] }, 140)[0], /실거래 켜짐/);
});
