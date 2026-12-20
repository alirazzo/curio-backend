'use strict';

const test   = require('node:test');
const assert = require('node:assert');

const U = require('../lib/util');
const { CATALOGUE, TOPICS } = require('../lib/catalogue');
const { extractRSSImage, pubmedQuery } = require('../lib/fetchers');
const { diversify, resolveTopics, orderPool } = require('../lib/feed');
const { TtlCache } = require('../lib/cache');

test('strip decodes named, decimal and hex entities', () => {
  assert.strictEqual(U.strip('<p>Don&#8217;t &amp; won&#x2019;t&nbsp;stop</p>'), 'Don’t & won’t stop');
});

test('excerpt cuts on a word boundary', () => {
  const e = U.excerpt('word '.repeat(100), 30);
  assert.ok(e.endsWith('…'));
  assert.ok(!e.includes('wor…'));
});

test('safeHttpUrl rejects javascript: and data: links', () => {
  assert.strictEqual(U.safeHttpUrl('javascript:alert(1)'), null);
  assert.strictEqual(U.safeHttpUrl('data:text/html,x'), null);
  assert.strictEqual(U.safeHttpUrl('https://a.org/x'), 'https://a.org/x');
});

test('dedup removes repeated URLs and titles', () => {
  const out = U.dedup([
    { url: 'a', title: 'Hello, World' },
    { url: 'a', title: 'Other' },
    { url: 'b', title: 'hello world' },
    { url: 'c', title: 'New' },
  ]);
  assert.deepStrictEqual(out.map(o => o.url), ['a', 'c']);
});

test('hashId is stable', () => {
  assert.strictEqual(U.hashId('x', 'https://a'), U.hashId('x', 'https://a'));
  assert.notStrictEqual(U.hashId('x', 'https://a'), U.hashId('x', 'https://b'));
});

test('settleWithin returns finished results at the deadline', async () => {
  const slow = new Promise(r => setTimeout(() => r('slow'), 200));
  const { results, partial } = await U.settleWithin([Promise.resolve('fast'), slow], 50);
  assert.deepStrictEqual(results, ['fast']);
  assert.strictEqual(partial, true);
});

test('catalogue uses the full library, maps every source to a known topic', () => {
  assert.ok(CATALOGUE.length > 500, 'expected 500+ sources, got ' + CATALOGUE.length);
  for (const s of CATALOGUE) assert.ok(TOPICS.includes(s.topic), s.id + ' → ' + s.topic);
  const rss = new Set(CATALOGUE.map(s => s.rss));
  assert.strictEqual(rss.size, CATALOGUE.length, 'no duplicate feed URLs');
  for (const t of TOPICS) assert.ok(CATALOGUE.some(s => s.topic === t), 'no sources for ' + t);
  assert.ok(CATALOGUE.some(s => s.lang === 'fr') && CATALOGUE.some(s => s.lang === 'ar'));
});

test('extractRSSImage handles media:content, enclosures and inline img', () => {
  assert.strictEqual(extractRSSImage({ mediaContent: { $: { url: 'https://i/1.jpg' } } }), 'https://i/1.jpg');
  assert.strictEqual(extractRSSImage({ enclosure: { url: 'https://i/2.jpg', type: 'image/jpeg' } }), 'https://i/2.jpg');
  assert.strictEqual(extractRSSImage({ enclosure: { url: 'https://i/a.mp3', type: 'audio/mpeg' } }), null);
  assert.strictEqual(extractRSSImage({ content: '<p><img src="https://i/3.png"></p>' }), 'https://i/3.png');
  assert.strictEqual(extractRSSImage({ content: '<img src="javascript:x">' }), null);
});

test('PubMed queries OR their terms', () => {
  const q = pubmedQuery('medicine');
  assert.ok(q.includes(' OR '));
  assert.strictEqual(pubmedQuery('history'), null);
});

test('diversify caps per source and avoids neighbours from the same source', () => {
  const now = new Date().toISOString();
  const items = [];
  for (let i = 0; i < 10; i++) items.push({ sourceId: 'a', topic: 't1', pubDate: now, reliability: 99, url: 'a' + i });
  for (let i = 0; i < 3; i++) items.push({ sourceId: 'b' + i, topic: 't2', pubDate: now, reliability: 50, url: 'b' + i });
  const out = diversify(items, 3);
  assert.strictEqual(out.filter(i => i.sourceId === 'a').length, 3);
  for (let i = 1; i < out.length; i++) {
    const othersLeft = out.slice(i).some(o => o.sourceId !== 'a');
    if (out[i].sourceId === 'a' && out[i - 1].sourceId === 'a' && othersLeft) {
      assert.fail('same source back to back while others were available');
    }
  }
});

test('resolveTopics validates input', () => {
  assert.deepStrictEqual(resolveTopics('space'), ['space']);
  assert.strictEqual(resolveTopics('nope'), null);
  assert.deepStrictEqual(resolveTopics('all', 'space,history,bogus'), ['space', 'history']);
  assert.strictEqual(resolveTopics('all').length, TOPICS.length);
});

test('TtlCache expires and caps entries', async () => {
  const c = new TtlCache(2);
  c.set('a', 1, 20); c.set('b', 2, 1000); c.set('c', 3, 1000);
  assert.strictEqual(c.get('a'), undefined); // evicted by the cap
  assert.strictEqual(c.get('c'), 3);
  c.set('d', 4, 5);
  await new Promise(r => setTimeout(r, 15));
  assert.strictEqual(c.get('d'), undefined);
});

test('orderPool is repeatable per seed and keeps every item', () => {
  const now = new Date().toISOString();
  const items = Array.from({ length: 30 }, (_, i) => ({ sourceId: 's' + (i % 10), topic: 't', pubDate: now, url: 'u' + i }));
  const pool = { items, version: 'v1' };
  const a = orderPool(pool, 42).map(i => i.url);
  assert.deepStrictEqual(orderPool(pool, 42).map(i => i.url), a);
  assert.notDeepStrictEqual(orderPool(pool, 7).map(i => i.url), a);
  assert.strictEqual(new Set(a).size, 30);
  assert.strictEqual(orderPool(pool, 0), items);
});
