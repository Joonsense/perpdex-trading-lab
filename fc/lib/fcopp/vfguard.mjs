// lg-1 liquidation guard runner (owner 2026-12-01 "한쪽에서 청산이 나면 그 즉시, 동일한 포지션도 닫아야한다").
// Shared by scripts/fcopp/volfarm-guard.mjs (launchd every 30 s) and volfarm-live.mjs (start of every 10 min run).
// Runs even when volfarm_live.STOP exists (a STOP from the scalp reconcile must not strand the surviving leg).
// On a lost leg: closes the rest at once (vfGuardStep), books the row, writes STOP so no new pair opens until owner checks,
// and sends one Telegram line (class real). Status file volfarm_guard.json.
import fs from 'node:fs';
import { fp, readJ, writeJ, lock } from './store.mjs';
import { VF_LIVE_FILE, vfStopFile } from './direxec.mjs';
import { vfGuardStep, bookClose } from './vflive.mjs';

export const GUARD_FILE = 'volfarm_guard.json';

// deps injected for tests: call, readQuotes, send(text), sleep, now, held (true when the caller already holds vfrun.lock)
export async function runVfGuard({ call, readQuotes, send = async () => {}, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), now = Date.now(), held = false } = {}) {
  const mode = readJ(fp('volfarm_live_mode.json'), null)?.mode || 'off';
  if (mode !== 'live') return { act: 'none', why: `mode ${mode}` };
  const rel = held ? () => {} : lock('vfrun.lock');
  if (!rel) return { act: 'wait', why: 'live runner holds vfrun.lock' };
  try {
    const BOOK = fp(VF_LIVE_FILE);
    const book = readJ(BOOK, null);
    if (!book?.open) return { act: 'none', why: 'no open pair' };
    const g = await vfGuardStep(book, { call, readQuotes, live: true, sleep, now });
    const st = readJ(fp(GUARD_FILE), {}) || {};
    const iso = new Date(now).toISOString();
    const coin = book.open.coin, key = `${g.act}:${book.open.at}`;
    let msg = null;
    if (g.act === 'closed') {
      bookClose(book, g.row, now);
      book.open = null;
      writeJ(BOOK, book);
      if (g.pre) {
        fs.writeFileSync(vfStopFile(), `${iso} liquidation guard early close ${coin}: ${g.row.why}; check margin, then delete this file\n`);
        msg = `[vf 청산 감시] ${coin} 청산가까지 ${Math.round(g.dist.min * 1e4) / 100}% (기준 3%) → 두 다리 미리 정리 완료. 손익 $${g.row.net}. 새 진입 멈춤 (STOP).`;
      } else {
        fs.writeFileSync(vfStopFile(), `${iso} liquidation guard closed ${coin}: ${g.lost.join(',')} leg lost; check venues, then delete this file\n`);
        msg = `[vf 청산 감시] ${coin} ${g.lost.join(',')} 쪽 포지션 사라짐 → 남은 쪽 즉시 정리 완료. 추정 손익 $${g.row.net} (사라진 쪽은 중간가 추정). 새 진입 멈춤 (STOP).`;
      }
    } else if (g.act === 'stop') {
      fs.writeFileSync(vfStopFile(), `${iso} liquidation guard: ${g.stop}\n`);
      if (st.alert_key !== key) msg = g.pre ? `[vf 청산 감시] ${coin} 청산가 근접 미리 정리 미완료: ${g.stop}. 30초마다 다시 시도.`
        : `[vf 청산 감시] ${coin} ${g.lost.join(',')} 쪽 사라짐, 남은 쪽 정리 미완료: ${g.stop}. 30초마다 다시 시도.`;
    } else if (g.act === 'wait' && g.lost?.length && st.alert_key !== key) {
      msg = `[vf 청산 감시] ${coin} ${g.lost.join(',')} 쪽 사라짐 감지, ${g.why}`;
    }
    if (msg) {
      try { await send(msg); } catch (e) { g.send_error = e.message; }
    }
    writeJ(fp(GUARD_FILE), { at: now, act: g.act, why: g.why ?? g.stop ?? null, lost: g.lost ?? null, have: g.have ?? null, dist: g.dist ?? null, pre: g.pre ?? false, alert_key: msg ? key : (st.alert_key ?? null) });
    return { ...g, msg };
  } finally { rel(); }
}
