'use strict';

const RSSParser = require('rss-parser');
const { TtlCache } = require('./cache');
const {
  strip, excerpt, readTime, hashId, oneYearAgo, parseDate, safeHttpUrl,
} = require('./util');

const NASA_KEY    = process.env.NASA_KEY    || 'DEMO_KEY';
const PIXABAY_KEY = process.env.PIXABAY_KEY || '';
const NCBI_EMAIL  = process.env.NCBI_EMAIL  || '';
const NCBI_KEY    = process.env.NCBI_API_KEY || '';
const USER_AGENT  = process.env.USER_AGENT  || 'Curio/2.0 (RSS reader)';

const MIN    = 60 * 1000;
const HOUR   = 60 * MIN;
const cache  = new TtlCache(2000);

const parser = new RSSParser({
  timeout: 6000,
  headers: { 'User-Agent': USER_AGENT },
  customFields: { item: [
    ['media:content',   'mediaContent',   { keepArray: false }],
    ['media:thumbnail', 'mediaThumbnail', { keepArray: false }],
    ['content:encoded', 'contentEncoded'],
  ]},
});

// ─── Feed health ───────────────────────────────────────────────────────────────
// A feed that fails 3 times in a row is skipped for 6 hours.
const health = new Map();

function recordOk(id, count) {
  health.set(id, { failures: 0, lastOk: Date.now(), lastCount: count, lastError: null, skipUntil: 0 });
}
function recordFail(id, err) {
  const h = health.get(id) || { failures: 0 };
  h.failures += 1;
  h.lastError = String(err && err.message || err).slice(0, 160);
  h.lastFail = Date.now();
  h.skipUntil = h.failures >= 3 ? Date.now() + 6 * HOUR : 0;
  health.set(id, h);
}
function isHealthy(id) {
  const h = health.get(id);
  return !h || !h.skipUntil || h.skipUntil < Date.now();
}
function healthSummary() {
  let ok = 0, failing = 0, skipped = 0;
  for (const h of health.values()) {
    if (h.skipUntil > Date.now()) skipped++;
    else if (h.failures) failing++;
    else ok++;
  }
  return { checked: health.size, ok, failing, skipped };
}
function failingFeeds() {
  return [...health.entries()]
    .filter(([, h]) => h.failures)
    .map(([id, h]) => ({ id, failures: h.failures, lastError: h.lastError, skipped: h.skipUntil > Date.now() }));
}

// ─── Images ────────────────────────────────────────────────────────────────────
function extractRSSImage(item) {
  for (const field of ['mediaContent', 'mediaThumbnail']) {
    const m = Array.isArray(item[field]) ? item[field][0] : item[field];
    const u = safeHttpUrl(m?.$?.url || m?.url);
    if (u) return u;
  }
  const enc = safeHttpUrl(item.enclosure?.url);
  if (enc && (!item.enclosure.type || item.enclosure.type.startsWith('image'))) return enc;
  const html = item.contentEncoded || item['content:encoded'] || item.content || '';
  const match = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return safeHttpUrl(match?.[1]);
}

/** Read the article page's og:image / twitter:image (first 150 KB only). */
async function fetchOgImage(pageUrl) {
  const key = 'og_' + pageUrl;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let image = null;
  try {
    const r = await fetch(pageUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok && (r.headers.get('content-type') || '').includes('html') && r.body) {
      const reader = r.body.getReader();
      let html = '';
      const dec = new TextDecoder();
      while (html.length < 150_000) {
        const { done, value } = await reader.read();
        if (done) break;
        html += dec.decode(value, { stream: true });
        if (/<\/head>/i.test(html)) break;
      }
      reader.cancel().catch(() => {});
      const m = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["'][^>]*>/i);
      const content = m && m[0].match(/content=["']([^"']+)["']/i);
      if (content) image = safeHttpUrl(new URL(strip(content[1]), r.url || pageUrl).href);
    }
  } catch { /* no image */ }
  cache.set(key, image, 24 * HOUR);
  return image;
}

// Optional last-resort stock photos per topic (only when PIXABAY_KEY is set).
const PIXABAY_QUERIES = {
  'life-sciences-pharma': 'biology microscope dna laboratory',
  'medicine':             'medical research healthcare',
  'ai-tech':              'technology circuit computer',
  'physical-sciences':    'physics chemistry laboratory',
  'space':                'galaxy nebula astronomy',
  'earth':                'landscape nature aerial',
  'society-economics':    'city people society',
  'history':              'ancient ruins archaeology',
  'arts-culture':         'museum painting library books',
};
const imagePool = new Map();

async function loadPixabayPools() {
  if (!PIXABAY_KEY) return;
  for (const [topic, q] of Object.entries(PIXABAY_QUERIES)) {
    try {
      const r = await fetch(
        `https://pixabay.com/api/?key=${PIXABAY_KEY}&q=${encodeURIComponent(q)}&image_type=photo&orientation=horizontal&per_page=60&safesearch=true&min_width=640`,
        { signal: AbortSignal.timeout(10000) },
      );
      const data = await r.json();
      const urls = (data.hits || []).map(h => h.webformatURL).filter(Boolean);
      if (urls.length) imagePool.set(topic, urls);
    } catch (e) { console.warn('[pixabay]', topic, e.message); }
  }
}
function pickStockImage(topic) {
  const pool = imagePool.get(topic) || [];
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}

// ─── RSS ───────────────────────────────────────────────────────────────────────
async function fetchRSS(src) {
  const key = 'rss_' + src.id;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const feed   = await parser.parseURL(src.rss);
    const cutoff = oneYearAgo();
    const items  = [];
    for (const item of feed.items || []) {
      const url = safeHttpUrl(item.link);
      const title = strip(item.title);
      if (!url || !title) continue;
      const date = parseDate(item.isoDate || item.pubDate);
      if (date && date < cutoff) continue;
      const text = strip(item.contentEncoded || item.content || item.contentSnippet || item.summary || '');
      items.push({
        id:          hashId(src.id, url),
        source:      src.domain,
        sourceLabel: src.name,
        sourceId:    src.id,
        reliability: src.reliability,
        stance:      src.stance,
        verified:    true,
        title,
        excerpt:     excerpt(text),
        image:       extractRSSImage(item),
        url,
        topic:       src.topic,
        lang:        src.lang,
        readTime:    readTime(text),
        type:        src.type,
        pubDate:     date ? date.toISOString() : null,
      });
      if (items.length >= 15) break;
    }
    recordOk(src.id, items.length);
    cache.set(key, items, 30 * MIN);
    return items;
  } catch (e) {
    recordFail(src.id, e);
    cache.set(key, [], 10 * MIN); // don't hammer a broken feed
    return [];
  }
}

// ─── PubMed ────────────────────────────────────────────────────────────────────
// Terms are OR-ed: PubMed ANDs bare words, which made the old queries too narrow.
const PUBMED_TERMS = {
  'life-sciences-pharma': ['drug discovery', 'gene therapy', 'CRISPR', 'microbiome', 'antibiotic resistance', 'clinical trial'],
  'medicine':             ['public health', 'treatment outcomes', 'vaccine', 'cancer immunotherapy', 'sleep'],
  'physical-sciences':    ['nanomaterials', 'materials science', 'biophysics', 'chemical synthesis'],
  'earth':                ['climate change', 'biodiversity', 'air pollution', 'conservation'],
  'society-economics':    ['cognitive neuroscience', 'social behavior', 'decision making', 'loneliness'],
};

function pubmedQuery(topic) {
  const terms = PUBMED_TERMS[topic];
  if (!terms) return null;
  return '(' + terms.map(t => `"${t}"[Title/Abstract]`).join(' OR ') + ') AND hasabstract AND english[lang]';
}

function ncbiParams() {
  let p = '&tool=curio';
  if (NCBI_EMAIL) p += '&email=' + encodeURIComponent(NCBI_EMAIL);
  if (NCBI_KEY)   p += '&api_key=' + encodeURIComponent(NCBI_KEY);
  return p;
}

async function fetchPubMed(topic, retmax = 6) {
  const query = pubmedQuery(topic);
  if (!query) return [];
  const key = 'pubmed_' + topic;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const fmt = d => d.toISOString().slice(0, 10).replace(/-/g, '/');
    const mindate = fmt(new Date(Date.now() - 120 * 24 * HOUR));
    const maxdate = fmt(new Date());
    const base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/';
    const s = await fetch(
      `${base}esearch.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmax=${retmax * 4}&sort=relevance&mindate=${mindate}&maxdate=${maxdate}&datetype=pdat&retmode=json${ncbiParams()}`,
      { signal: AbortSignal.timeout(8000) },
    ).then(r => r.json());
    const ids = (s.esearchresult?.idlist || []).sort(() => Math.random() - 0.5).slice(0, retmax);
    if (!ids.length) { cache.set(key, [], 30 * MIN); return []; }
    const sum = await fetch(
      `${base}esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json${ncbiParams()}`,
      { signal: AbortSignal.timeout(8000) },
    ).then(r => r.json());
    const items = (sum.result?.uids || []).map(uid => {
      const rec = sum.result[uid];
      if (!rec || !rec.title) return null;
      const authors = (rec.authors || []).slice(0, 3).map(a => a.name).join(', ');
      const journal = rec.fulljournalname || rec.source || 'PubMed';
      const url = 'https://pubmed.ncbi.nlm.nih.gov/' + uid + '/';
      return {
        id:          'pubmed_' + uid,
        source:      'pubmed.ncbi.nlm.nih.gov',
        sourceLabel: journal.length > 35 ? journal.slice(0, 35) + '…' : journal,
        sourceId:    'pubmed',
        reliability: 90,
        stance:      'Peer-reviewed research',
        verified:    true,
        title:       strip(rec.title),
        excerpt:     'Research paper' + (authors ? ' · ' + authors : '') + ' · ' + journal,
        image:       null,
        url,
        topic,
        lang:        'en',
        readTime:    '6 min',
        type:        'research',
        pubDate:     parseDate(rec.sortpubdate || rec.pubdate)?.toISOString() || null,
      };
    }).filter(Boolean);
    cache.set(key, items, 60 * MIN);
    return items;
  } catch (e) {
    console.warn('[pubmed]', topic, e.message);
    return [];
  }
}

// ─── NASA APOD ─────────────────────────────────────────────────────────────────
// Ask for the last 30 days; `count=` returned random days since 1995, which
// the one-year filter then threw away.
async function fetchNASA() {
  const hit = cache.get('nasa');
  if (hit) return hit;
  try {
    const start = new Date(Date.now() - 30 * 24 * HOUR).toISOString().slice(0, 10);
    const data = await fetch(
      `https://api.nasa.gov/planetary/apod?api_key=${NASA_KEY}&start_date=${start}&thumbs=true`,
      { signal: AbortSignal.timeout(8000) },
    ).then(r => r.json());
    if (!Array.isArray(data)) throw new Error(data?.error?.message || data?.msg || 'bad response');
    const items = data
      .filter(d => d.title && (d.media_type === 'image' || d.thumbnail_url))
      .map(d => {
        const text = strip(d.explanation);
        return {
          id:          'nasa_' + d.date,
          source:      'apod.nasa.gov',
          sourceLabel: 'NASA Picture of the Day',
          sourceId:    'nasa',
          reliability: 98,
          stance:      null,
          verified:    true,
          title:       strip(d.title),
          excerpt:     excerpt(text),
          image:       safeHttpUrl(d.media_type === 'image' ? d.url : d.thumbnail_url),
          url:         `https://apod.nasa.gov/apod/ap${d.date.replace(/-/g, '').slice(2)}.html`,
          topic:       'space',
          lang:        'en',
          readTime:    readTime(text),
          type:        'learn',
          pubDate:     parseDate(d.date)?.toISOString() || null,
        };
      });
    cache.set('nasa', items, 6 * HOUR);
    return items;
  } catch (e) {
    console.warn('[nasa]', e.message);
    cache.set('nasa', [], 15 * MIN);
    return [];
  }
}

module.exports = {
  fetchRSS, fetchPubMed, fetchNASA, fetchOgImage, extractRSSImage, pubmedQuery,
  loadPixabayPools, pickStockImage, isHealthy, healthSummary, failingFeeds,
  cache, PIXABAY_KEY,
};
