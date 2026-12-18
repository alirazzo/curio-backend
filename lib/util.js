'use strict';

const crypto = require('crypto');
const he     = require('he');

/** Strip tags and decode every HTML entity (named, decimal and hex). */
function strip(html) {
  return he.decode(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function excerpt(text, max = 240) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut) + '…';
}

function readTime(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200)) + ' min';
}

function shuffle(a) {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

/** Stable short id for a URL, so the same article always has the same id. */
function hashId(prefix, s) {
  return prefix + '_' + crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
}

function oneYearAgo(now = Date.now()) {
  const d = new Date(now);
  d.setFullYear(d.getFullYear() - 1);
  return d;
}

/** Parse a date; returns null when missing or invalid. */
function parseDate(s) {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/** Only http(s) URLs are allowed through to the client. */
function safeHttpUrl(u) {
  try {
    const url = new URL(String(u || '').trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

function normaliseTitle(t) {
  return String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Drop items with a repeated URL or a repeated (normalised) title. */
function dedup(items) {
  const urls = new Set();
  const titles = new Set();
  return items.filter(c => {
    const t = normaliseTitle(c.title);
    if (urls.has(c.url) || (t && titles.has(t))) return false;
    urls.add(c.url);
    if (t) titles.add(t);
    return true;
  });
}

/** Run async task factories with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { results[i] = { status: 'fulfilled', value: await fn(items[i], i) }; }
      catch (e) { results[i] = { status: 'rejected', reason: e }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Start every promise, but resolve after `ms` with whatever has finished.
 * Slow ones keep running (and fill their caches) in the background.
 */
function settleWithin(promises, ms) {
  const results = promises.map(() => undefined);
  let done = 0;
  return new Promise(resolve => {
    const finish = () => resolve({ results: results.filter(r => r !== undefined), partial: done < promises.length });
    const timer = setTimeout(finish, ms);
    if (!promises.length) { clearTimeout(timer); finish(); return; }
    promises.forEach((p, i) => {
      Promise.resolve(p).then(
        v => { results[i] = v; },
        () => { results[i] = null; },
      ).finally(() => {
        done++;
        if (done === promises.length) { clearTimeout(timer); finish(); }
      });
    });
  });
}

module.exports = {
  strip, excerpt, readTime, shuffle, hashId, oneYearAgo, parseDate,
  safeHttpUrl, normaliseTitle, dedup, mapLimit, settleWithin,
};
