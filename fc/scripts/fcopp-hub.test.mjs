import test from 'node:test';
import assert from 'node:assert/strict';
import { FARM_OK, farmHtml, hubSrc, HUB_VIEWS, rowHash, frameHash } from '../lib/fcopp/hub.mjs';
import { carryHtml } from './fcpaper/handler.mjs';

test('farmHtml points 8077 api and font paths under /farm', () => {
  const h = `fetch('/api/lab'); fetch("/api/overview"); x=\`/api/agg\`; @font-face{src:url(/fonts/geist-latin.woff2)} <a href="/other">`;
  const o = farmHtml(h);
  assert.match(o, /'\/farm\/api\/lab'/);
  assert.match(o, /"\/farm\/api\/overview"/);
  assert.match(o, /`\/farm\/api\/agg`/);
  assert.match(o, /url\(\/farm\/fonts\/geist-latin\.woff2\)/);
  assert.match(o, /href="\/other"/, 'other links untouched');
});

test('FARM_OK lets only the read routes through', () => {
  for (const p of ['/', '/api/lab', '/api/overview', '/fonts/geist-latin.woff2']) assert.ok(FARM_OK.test(p), p);
  for (const p of ['/api/x/y', '/../etc/passwd', '/api/lab?x=1', '/fonts/../x', '/docs', '']) assert.ok(!FARM_OK.test(p), p);
});

test('hubSrc defaults to 내 돈 and maps farm sub views', () => {
  assert.deepEqual(hubSrc(''), { view: 'money', src: HUB_VIEWS.money.src });
  assert.deepEqual(hubSrc('#nope'), { view: 'money', src: HUB_VIEWS.money.src });
  assert.equal(hubSrc('#board').src, '/board');
  assert.equal(Object.values(HUB_VIEWS).filter((v) => !v.more).length, 4, 'four main tabs, the rest under 더보기');
  assert.deepEqual(hubSrc('#farm:lab'), { view: 'farm', src: '/farm/#lab' });
  assert.deepEqual(hubSrc('#farm:<x>'), { view: 'farm', src: '/farm/' });
  assert.equal(hubSrc('#terminal').src, '/terminal');
});

test('hubSrc maps opps sub views and rejects odd ones', () => {
  assert.deepEqual(hubSrc('#opps:paper?type=x'), { view: 'opps', src: '/opps#/paper?type=x' });
  assert.deepEqual(hubSrc('#opps'), { view: 'opps', src: HUB_VIEWS.opps.src });
  assert.deepEqual(hubSrc('#opps:<script>'), { view: 'opps', src: HUB_VIEWS.opps.src });
  assert.equal(hubSrc('#carry').src, '/carry/');
});

test('rowHash turns board links into hub hashes', () => {
  assert.equal(rowHash('/farm/#lab'), 'farm:lab');
  assert.equal(rowHash('/farm/'), 'farm');
  assert.equal(rowHash('#/paper?type=x'), 'opps:paper?type=x');
  assert.equal(rowHash('https://x.y'), null);
  assert.equal(rowHash(null), null);
});

test('carryHtml points carry pages under the prefix', () => {
  const h = `fetch('/api/runs'); <a href="/research">r</a> <a href="/">h</a> <link href="/swan.css">`;
  assert.equal(carryHtml(h), h, 'no prefix = unchanged');
  const o = carryHtml(h, '/carry');
  assert.match(o, /'\/carry\/api\/runs'/);
  assert.match(o, /href="\/carry\/research"/);
  assert.match(o, /href="\/carry\/"/);
  assert.match(o, /href="\/swan.css"/);
});

test('frameHash: a link inside a screen moves the hub menu to that screen, round trip with hubSrc', () => {
  assert.equal(frameHash('/terminal', ''), 'terminal');
  assert.equal(frameHash('/opps', '#/overview'), 'opps');
  assert.equal(frameHash('/opps', '#/list?status=new'), 'opps:list?status=new');
  assert.equal(frameHash('/farm/', '#lab'), 'farm:lab');
  assert.equal(frameHash('/farm/', ''), 'farm');
  assert.equal(frameHash('/carry/', ''), 'carry');
  assert.equal(frameHash('/money', ''), 'money');
  assert.equal(frameHash('/carry/research', ''), null, 'not a hub start page');
  assert.equal(frameHash('/nope', ''), null);
  for (const k of Object.keys(HUB_VIEWS)) {
    const u = new URL(hubSrc('#' + k).src, 'http://h');
    assert.equal(frameHash(u.pathname, u.hash), k, k);
  }
  for (const h of ['farm:lab', 'opps:list?status=new']) {
    const u = new URL(hubSrc('#' + h).src, 'http://h');
    assert.equal(frameHash(u.pathname, u.hash), h, h);
  }
});
