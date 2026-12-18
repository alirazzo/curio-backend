'use strict';

const express = require('express');
const cors    = require('cors');

const { CATALOGUE, TOPICS } = require('./lib/catalogue');
const F    = require('./lib/fetchers');
const Feed = require('./lib/feed');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render sits behind a proxy; needed for real client IPs

// ─── CORS ──────────────────────────────────────────────────────────────────────
// Set ALLOWED_ORIGINS="https://your-site.netlify.app,http://localhost:5173" to restrict.
const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors(allowed.length ? { origin: allowed } : {}));

// ─── Rate limiting (per IP, in memory) ─────────────────────────────────────────
const RATE_LIMIT = parseInt(process.env.RATE_LIMIT_PER_MIN, 10) || 120;
const hits = new Map();
setInterval(() => hits.clear(), 60 * 1000).unref();
app.use('/api/', (req, res, next) => {
  const n = (hits.get(req.ip) || 0) + 1;
  hits.set(req.ip, n);
  if (n > RATE_LIMIT) return res.status(429).json({ error: 'Too many requests, try again in a minute.' });
  next();
});

const LANGS = ['all', 'en', 'fr', 'ar'];

// ─── /api/feed ─────────────────────────────────────────────────────────────────
// ?category=<topic>|all  ?topics=a,b (with category=all)  ?lang=all|en|fr|ar
// ?offset=0  ?limit=20 (max 60). Responses include nextOffset for paging.
// ?seed=<int> gives a different, repeatable order of the same pool (pull-to-refresh).
app.get('/api/feed', async (req, res) => {
  try {
    const lang = LANGS.includes(req.query.lang) ? req.query.lang : 'all';
    const topics = Feed.resolveTopics(req.query.category || 'all', req.query.topics);
    if (!topics) return res.status(400).json({ error: 'Unknown category', categories: TOPICS });
    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 60);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const seed   = Math.abs(parseInt(req.query.seed, 10) || 0) % 2147483647;

    const pool    = await Feed.getPool({ topics, lang });
    const ordered = Feed.orderPool(pool, seed);
    const items   = ordered.slice(offset, offset + limit);
    const nextOffset = offset + items.length < ordered.length ? offset + items.length : null;

    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      items,
      count: items.length,
      total: pool.items.length,
      offset,
      nextOffset,
      version: pool.version,
      category: topics.length === 1 ? topics[0] : 'all',
      lang,
    });
  } catch (e) {
    console.error('[/api/feed]', e);
    res.status(500).json({ error: 'Feed error' });
  }
});

// ─── /api/sources ──────────────────────────────────────────────────────────────
app.get('/api/sources', (req, res) => {
  const byTopic = {};
  const byLang = {};
  for (const s of CATALOGUE) {
    byTopic[s.topic] = (byTopic[s.topic] || 0) + 1;
    byLang[s.lang] = (byLang[s.lang] || 0) + 1;
  }
  res.json({ total: CATALOGUE.length, byTopic, byLang });
});

// ─── /health ───────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status:   'ok',
    uptime:   Math.round(process.uptime()) + 's',
    sources:  CATALOGUE.length,
    topics:   TOPICS.length,
    cached:   F.cache.size,
    pools:    Feed.pools.size,
    feeds:    F.healthSummary(),
    pixabay:  F.PIXABAY_KEY ? 'set' : 'not set (optional)',
  });
});

app.get('/health/feeds', (req, res) => res.json({ failing: F.failingFeeds() }));

// ─── Start ─────────────────────────────────────────────────────────────────────
if (require.main === module) {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => {
    console.log(`Curio on port ${PORT} — ${CATALOGUE.length} sources · ${TOPICS.length} topics`);
    F.loadPixabayPools().finally(() => Feed.warm());
    setInterval(F.loadPixabayPools, 24 * 60 * 60 * 1000).unref();
    // Keep the main pools hot while the server is awake.
    setInterval(Feed.warm, 14 * 60 * 1000).unref();
  });
}

module.exports = app;
