'use strict';

const fs   = require('fs');
const path = require('path');

const LIBRARY = require('../sources.js');
const CORE    = require('../sources-core.js');

/** The 9 topics the app shows. */
const TOPICS = [
  'life-sciences-pharma', 'medicine', 'ai-tech', 'physical-sciences', 'space',
  'earth', 'society-economics', 'history', 'arts-culture',
];

/** sources.js categories → app topics. */
const CATEGORY_TO_TOPIC = {
  pharma: 'life-sciences-pharma', biology: 'life-sciences-pharma', microbiology: 'life-sciences-pharma',
  medicine: 'medicine', psychology: 'society-economics',
  ai: 'ai-tech', technology: 'ai-tech',
  science: 'physical-sciences', chemistry: 'physical-sciences',
  space: 'space',
  environment: 'earth', geography: 'earth',
  economics: 'society-economics', geopolitics: 'society-economics', news: 'society-economics',
  history: 'history',
  art: 'arts-culture', literature: 'arts-culture', philosophy: 'arts-culture',
};

const DEFAULT_RELIABILITY = 80;

function fromLibrary(s) {
  return {
    id:          s.id,
    name:        s.name,
    domain:      s.domain,
    rss:         s.rss,
    topic:       CATEGORY_TO_TOPIC[s.category] || null,
    lang:        s.lang || 'en',
    type:        s.type || 'learn',
    reliability: typeof s.reliability === 'number' ? s.reliability : DEFAULT_RELIABILITY,
    stance:      s.stance || null,
  };
}

function fromCore(s) {
  return {
    id:          s.id,
    name:        s.label,
    domain:      s.domain,
    rss:         s.url,
    topic:       s.topic,
    lang:        s.lang || 'en',
    type:        'learn',
    reliability: DEFAULT_RELIABILITY,
    stance:      null,
  };
}

/**
 * Load an optional feed-status.json written by `npm run check-feeds`.
 * Feeds it lists as dead are left out of the catalogue.
 */
function loadDeadList() {
  try {
    const file = path.join(__dirname, '..', 'feed-status.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Set((data.dead || []).map(d => d.rss));
  } catch { return new Set(); }
}

function buildCatalogue() {
  const dead = loadDeadList();
  const byRss = new Map();
  const ids = new Set();
  // Library first (it carries reliability scores); the core list fills in the rest.
  for (const s of [...LIBRARY.map(fromLibrary), ...CORE.map(fromCore)]) {
    if (!s.topic || !s.rss || dead.has(s.rss)) continue;
    const existing = byRss.get(s.rss);
    if (existing) {
      // Keep the library entry, but take a language from the core list if set.
      if (existing.lang === 'en' && s.lang !== 'en') existing.lang = s.lang;
      continue;
    }
    let id = s.id;
    while (ids.has(id)) id += '_';
    ids.add(id);
    byRss.set(s.rss, { ...s, id });
  }
  return [...byRss.values()];
}

const CATALOGUE = buildCatalogue();

module.exports = { TOPICS, CATEGORY_TO_TOPIC, CATALOGUE, buildCatalogue };
