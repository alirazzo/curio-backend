'use strict';

const { CATALOGUE, TOPICS } = require('./catalogue');
const F = require('./fetchers');
const { dedup, settleWithin, mapLimit } = require('./util');

const POOL_FRESH_MS   = 15 * 60 * 1000; // serve without refreshing
const POOL_PARTIAL_MS = 60 * 1000;      // a pool built from a timed-out gather refreshes sooner
const BUILD_DEADLINE  = 9000;           // answer the first request within ~9s
const MAX_PER_SOURCE  = 3;

// ─── Source selection ──────────────────────────────────────────────────────────
/** Weighted random sample without replacement (weight = reliability²). */
function weightedSample(list, n) {
  const pool = list.map(s => ({ s, w: Math.pow(Math.max(s.reliability, 30) / 100, 2) }));
  const out = [];
  while (out.length < n && pool.length) {
    const total = pool.reduce((a, p) => a + p.w, 0);
    let r = Math.random() * total;
    let i = 0;
    for (; i < pool.length - 1; i++) { r -= pool[i].w; if (r <= 0) break; }
    out.push(pool.splice(i, 1)[0].s);
  }
  return out;
}

function pickSources(topics, lang, perTopic) {
  const chosen = [];
  for (const topic of topics) {
    const candidates = CATALOGUE.filter(s =>
      s.topic === topic &&
      (lang === 'all' || s.lang === lang) &&
      F.isHealthy(s.id));
    chosen.push(...weightedSample(candidates, perTopic));
  }
  return chosen;
}

// ─── Ranking ───────────────────────────────────────────────────────────────────
function score(item, now = Date.now(), rand = Math.random) {
  const t = item.pubDate ? Date.parse(item.pubDate) : NaN;
  const ageDays = isNaN(t) ? 60 : Math.max(0, (now - t) / 86400000);
  const recency = Math.exp(-ageDays / 21);                // ~half after 2 weeks
  const reliability = (item.reliability || 80) / 100;
  return 0.55 * recency + 0.30 * reliability + 0.15 * rand();
}

/**
 * Order by score, but avoid runs: the same source never appears twice within
 * 6 cards, the same topic is not repeated back-to-back when there is a choice,
 * and no source has more than `maxPerSource` items in the pool.
 */
function diversify(items, maxPerSource = MAX_PER_SOURCE, rand = Math.random) {
  const keyOf = it => it.sourceId || it.source || 'unknown';
  const buckets = new Map();
  for (const it of items.map(i => ({ i, s: score(i, Date.now(), rand) })).sort((a, b) => b.s - a.s)) {
    const k = keyOf(it.i);
    if (!buckets.has(k)) buckets.set(k, []);
    const b = buckets.get(k);
    if (b.length < maxPerSource) b.push(it);
  }
  const out = [];
  const recent = [];
  while (buckets.size) {
    let best = null, bestKey = null, bestVal = -Infinity;
    const prevTopic = out.length ? out[out.length - 1].topic : null;
    for (const [k, b] of buckets) {
      const head = b[0];
      let v = head.s;
      const lastSeen = recent.lastIndexOf(k);
      if (lastSeen === recent.length - 1 && lastSeen >= 0) v -= 10;        // never back-to-back if avoidable
      else if (lastSeen >= 0) v -= 0.6 * (lastSeen + 1) / recent.length;  // softer the further back
      if (head.i.topic === prevTopic) v -= 0.25;
      if (v > bestVal) { bestVal = v; best = b; bestKey = k; }
    }
    out.push(best.shift().i);
    recent.push(bestKey);
    if (recent.length > 6) recent.shift();
    if (!best.length) buckets.delete(bestKey);
  }
  return out;
}

/** Small seeded PRNG (mulberry32), so a seed always gives the same order. */
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const orderings = new Map(); // version|seed → ordered items

/**
 * The same pool in a different (but repeatable) order for each seed, so
 * pull-to-refresh shows new cards first while paging stays consistent.
 */
function orderPool(pool, seed) {
  if (!seed) return pool.items;
  const key = pool.version + '|' + seed;
  let items = orderings.get(key);
  if (!items) {
    items = diversify(pool.items, MAX_PER_SOURCE, seededRandom(seed));
    orderings.set(key, items);
    while (orderings.size > 300) orderings.delete(orderings.keys().next().value);
  }
  return items;
}

// ─── Pool building ─────────────────────────────────────────────────────────────
async function fillImages(items) {
  const missing = items.filter(i => !i.image).slice(0, 80);
  await mapLimit(missing, 8, async it => { it.image = await F.fetchOgImage(it.url); });
  for (const it of items) if (!it.image) it.image = F.pickStockImage(it.topic);
}

async function buildPool({ topics, lang }) {
  const single = topics.length === 1;
  const perTopic = single ? 14 : Math.max(4, Math.ceil(36 / topics.length));
  const sources = pickSources(topics, lang, perTopic);

  const tasks = sources.map(s => F.fetchRSS(s));
  if (lang === 'all' || lang === 'en') {
    for (const t of topics) tasks.push(F.fetchPubMed(t, single ? 6 : 3));
    if (topics.includes('space')) tasks.push(F.fetchNASA());
  }

  const { results, partial } = await settleWithin(tasks, BUILD_DEADLINE);
  let items = dedup(results.filter(Boolean).flat());
  // Research papers are useful but dense: keep them to about 1 in 8 cards.
  const research = items.filter(i => i.type === 'research');
  const maxResearch = Math.max(2, Math.round(items.length / 8));
  if (research.length > maxResearch) {
    const drop = new Set(research.slice(maxResearch));
    items = items.filter(i => !drop.has(i));
  }
  await settleWithin([fillImages(items)], 5000);
  items = diversify(items);
  return { items, partial, builtAt: Date.now(), version: Date.now().toString(36) };
}

const pools = new Map();     // key → pool
const building = new Map();  // key → in-flight promise

function poolKey(topics, lang) { return lang + '|' + topics.slice().sort().join(','); }

function isFresh(pool) {
  const age = Date.now() - pool.builtAt;
  return age < (pool.partial ? POOL_PARTIAL_MS : POOL_FRESH_MS);
}

function refresh(key, opts) {
  if (building.has(key)) return building.get(key);
  const p = buildPool(opts)
    .then(pool => {
      // Never replace a good pool with an empty one (e.g. network blip).
      if (pool.items.length || !pools.has(key)) pools.set(key, pool);
      return pools.get(key);
    })
    .finally(() => building.delete(key));
  building.set(key, p);
  return p;
}

/** Stale-while-revalidate: return what we have, refresh in the background. */
async function getPool({ topics, lang }) {
  const key = poolKey(topics, lang);
  const pool = pools.get(key);
  if (pool) {
    if (!isFresh(pool)) refresh(key, { topics, lang }).catch(e => console.error('[pool]', e));
    return pool;
  }
  return refresh(key, { topics, lang });
}

/** Parse ?category= and ?topics= into a validated topic list. */
function resolveTopics(category, topicsParam) {
  if (category && category !== 'all') return TOPICS.includes(category) ? [category] : null;
  if (topicsParam) {
    const list = String(topicsParam).split(',').map(s => s.trim()).filter(t => TOPICS.includes(t));
    if (list.length) return [...new Set(list)];
  }
  return TOPICS.slice();
}

function warm() {
  return Promise.allSettled([
    getPool({ topics: TOPICS.slice(), lang: 'all' }),
    getPool({ topics: TOPICS.slice(), lang: 'en' }),
  ]);
}

module.exports = { getPool, orderPool, seededRandom, resolveTopics, diversify, score, weightedSample, pickSources, warm, pools };
