// One port hub helpers (owner 2026-11-19 "1개의 포트에 다양하게 넣고 선택"). 8749 shows the 8077 swan-farm UI under /farm
// by proxying only its read routes; these two pure helpers decide which paths pass and rewrite the page's absolute paths.
export const FARM_OK = /^\/(api\/[a-z_]+|fonts\/[a-z-]+\.woff2)?$/;

export function farmHtml(html) {
  return html.replace(/(['"`])\/api\//g, '$1/farm/api/').replace(/url\(\/fonts\//g, 'url(/farm/fonts/');
}

// hub screens: key -> iframe src. Keys are what the hub keeps in its hash (#board, #farm:lab ...).
// owner 2026-11-20 "메뉴항목이 너무 많은데 ... 간편하지만 디테일하게": four main tabs, the rest under 더보기 (`more`).
export const HUB_VIEWS = {
  money: { src: '/money', ko: '내 돈' },
  live: { src: '/live', ko: '실거래' },
  chance: { src: '/chance', ko: '기회 판정' },
  check: { src: '/check', ko: '검사·기록' },
  board: { src: '/board', ko: '판정판', more: true },
  opps: { src: '/opps#/overview', ko: '기회 지휘실', more: true },
  farm: { src: '/farm/', ko: '연구소·봇', more: true },
  carry: { src: '/carry/', ko: '펀딩 캐리', more: true },
  terminal: { src: '/terminal', ko: '리서치 터미널', more: true },
};
export const HUB_DEFAULT = 'money';
// '#farm:lab' opens a farm view, '#opps:paper?type=x' a 지휘실 view; anything else falls back to the tab's start page.
export function hubSrc(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const i = raw.indexOf(':');
  const k = i < 0 ? raw : raw.slice(0, i), sub = i < 0 ? '' : raw.slice(i + 1);
  const view = HUB_VIEWS[k] ? k : HUB_DEFAULT;
  if (view === 'farm' && /^[a-z]+$/.test(sub)) return { view, src: `/farm/#${sub}` };
  if (view === 'opps' && /^[a-z]+(\?[\w=&%.,>-]*)?$/.test(sub)) return { view, src: `/opps#/${sub}` };
  return { view, src: HUB_VIEWS[view].src };
}
// The reverse of hubSrc (owner 2026-11-20 "메뉴 버튼들 중에서 뭐 반영되는것도 있고 안되는것들도"): a link inside a screen
// (지휘실 → 리서치 터미널, 터미널 → 지휘실 목록, farm 탭) changes the iframe but the hub menu stayed on the old tab.
// path + hash of the iframe -> the hub hash that shows it, or null when the page is not a hub screen.
export function frameHash(pathname, hash = '') {
  const p = String(pathname || ''), h = String(hash || '').replace(/^#/, '');
  if (p === '/farm' || p.startsWith('/farm/')) return /^[a-z]+$/.test(h) ? `farm:${h}` : 'farm';
  if (p === '/opps') { const sub = h.replace(/^\//, ''); return sub && sub !== 'overview' && /^[a-z]+(\?[\w=&%.,>-]*)?$/.test(sub) ? `opps:${sub}` : 'opps'; }
  for (const [k, v] of Object.entries(HUB_VIEWS)) if (v.src.split('#')[0] === p) return k;
  return null;
}
// A board row link to a hub hash: '/farm/#lab' -> 'farm:lab', '#/paper?type=x' -> 'opps:paper?type=x'.
export function rowHash(link) {
  const h = String(link || '');
  if (h.startsWith('/farm')) return 'farm' + (h.split('#')[1] ? ':' + h.split('#')[1] : '');
  if (h.startsWith('#/')) return 'opps:' + h.slice(2);
  return null;
}
