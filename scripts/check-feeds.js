#!/usr/bin/env node
'use strict';

// Tests every feed in the catalogue and reports which ones work.
//   npm run check-feeds            → print a summary
//   npm run check-feeds -- --write → also write feed-status.json; the server
//                                    then leaves out feeds listed as dead.

const fs   = require('fs');
const path = require('path');
const RSSParser = require('rss-parser');

// Check against the full catalogue, ignoring any existing dead list.
const statusFile = path.join(__dirname, '..', 'feed-status.json');
const { buildCatalogue } = require('../lib/catalogue');
const { mapLimit } = require('../lib/util');

const parser = new RSSParser({ timeout: 12000, headers: { 'User-Agent': 'Curio/2.0 (feed check)' } });

async function main() {
  const write = process.argv.includes('--write');
  let saved = null;
  if (fs.existsSync(statusFile)) { saved = fs.readFileSync(statusFile); fs.unlinkSync(statusFile); }
  const sources = buildCatalogue();
  if (saved && !write) fs.writeFileSync(statusFile, saved);

  console.log(`Checking ${sources.length} feeds…`);
  const cutoff = Date.now() - 365 * 86400000;
  const results = await mapLimit(sources, 12, async s => {
    const t = Date.now();
    try {
      const feed = await parser.parseURL(s.rss);
      const items = feed.items || [];
      const recent = items.filter(i => {
        const d = Date.parse(i.isoDate || i.pubDate);
        return isNaN(d) || d >= cutoff;
      }).length;
      return { id: s.id, rss: s.rss, topic: s.topic, lang: s.lang, ok: true, items: items.length, recent, ms: Date.now() - t };
    } catch (e) {
      return { id: s.id, rss: s.rss, topic: s.topic, lang: s.lang, ok: false, error: String(e.message).slice(0, 120), ms: Date.now() - t };
    }
  });

  const rows  = results.map(r => r.value);
  const alive = rows.filter(r => r.ok && r.recent > 0);
  const stale = rows.filter(r => r.ok && r.recent === 0);
  const dead  = rows.filter(r => !r.ok);

  const byTopic = {};
  for (const r of alive) byTopic[r.topic] = (byTopic[r.topic] || 0) + 1;
  console.log(`\nWorking: ${alive.length}   No posts in a year: ${stale.length}   Failing: ${dead.length}`);
  console.log('Working feeds per topic:', byTopic);
  if (dead.length) {
    console.log('\nFailing feeds:');
    for (const d of dead) console.log(`  ${d.id.padEnd(24)} ${d.error}`);
  }

  if (write) {
    const out = {
      checkedAt: new Date().toISOString(),
      alive: alive.length,
      dead: [...dead, ...stale].map(({ id, rss, error }) => ({ id, rss, error: error || 'no posts in the last year' })),
    };
    fs.writeFileSync(statusFile, JSON.stringify(out, null, 2) + '\n');
    console.log(`\nWrote ${path.relative(process.cwd(), statusFile)} (${out.dead.length} feeds will be skipped).`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
