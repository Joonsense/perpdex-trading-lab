// sw-1 (2026-11-25): a STOP file turns every live order off without a word. 11-24 23:17Z dir_exec.STOP held live off for
// about 7 h before anyone looked (rc-1). owner runs without a Claude session for days, so a STOP must reach Telegram.
// Pure rule: one line when a STOP file appears or its note changes, a reminder every remind_ms while it stays, one line
// when it is cleared. The bot never clears a STOP itself (that stays the owner's call after checking the venue).
export const STOP_WATCH = { remind_ms: 6 * 3600_000, files: ['dir_exec.STOP', 'exec.STOP'] };

export function stopAlerts(seen, prev = {}, now = Date.now(), rule = STOP_WATCH) {
  const lines = [];
  const next = {};
  for (const [name, note] of Object.entries(seen)) {
    if (note == null) {
      if (prev[name]) lines.push(`실거래 정지 해제됨: ${name}`);
      continue;
    }
    const p = prev[name];
    const changed = !p || p.note !== note;
    const remind = p && !changed && now - p.sent_at >= rule.remind_ms;
    if (changed || remind) {
      const since = p && !changed ? ` (${((now - p.first_at) / 3600_000).toFixed(1)}시간째)` : '';
      lines.push(`실거래 정지 중${since}: ${name} = ${String(note).trim().slice(0, 240)} · 새 진입 없음, 청산 감시는 계속 · 거래소 확인 뒤 파일을 지우면 재개`);
      next[name] = { note, first_at: changed ? now : p.first_at, sent_at: now };
    } else next[name] = p;
  }
  return { lines, state: next };
}
