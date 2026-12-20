'use strict';

/** Small in-memory cache with per-entry TTL and a size cap (oldest out first). */
class TtlCache {
  constructor(maxEntries = 1000) {
    this.max = maxEntries;
    this.map = new Map();
  }

  /** Returns undefined when missing or expired. */
  get(key) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (Date.now() > e.expires) { this.map.delete(key); return undefined; }
    return e.value;
  }

  set(key, value, ttlMs) {
    this.map.delete(key); // re-insert so Map order tracks age
    this.map.set(key, { value, expires: Date.now() + ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }

  get size() { return this.map.size; }
}

module.exports = { TtlCache };
