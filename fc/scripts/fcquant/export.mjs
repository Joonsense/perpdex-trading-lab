// 로컬 운영 DB(venue_market_hourly) 시간봉을 거래소별 CSV 로 내보낸다. 읽기 전용, 외부 호출 없음.
// node --env-file=.env scripts/fcquant/export.mjs <출력폴더>
import pg from 'postgres';
import fs from 'node:fs';
const out = process.argv[2]; if (!out) { console.error('usage: export.mjs <dir>'); process.exit(2); }
const sql = pg(process.env.DATABASE_URL, { max: 1 });
for (const v of ['lighter', 'hyperliquid', 'extended', 'pacifica']) {
  const rows = await sql.begin('read only', t => t`select extract(epoch from ts)::bigint t, canonical c, mark_px p, funding_1h f, oi_usd oi, vol24_usd v, spread_bps s from venue_market_hourly where venue=${v} and mark_px>0`);
  fs.writeFileSync(`${out}/vmh_${v}.csv`, 't,c,p,f,oi,v,s\n' + rows.map(r => [r.t, r.c, r.p, r.f ?? '', r.oi ?? '', r.v ?? '', r.s ?? ''].join(',')).join('\n'));
  console.log(v, rows.length);
}
await sql.end();
