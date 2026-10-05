// Simple in-memory LRU-like cache with TTL
const DEFAULT_MAX = process.env.LOCAL_CACHE_MAX_ITEMS ? parseInt(process.env.LOCAL_CACHE_MAX_ITEMS, 10) : 1000;
const DEFAULT_TTL = process.env.LOCAL_CACHE_TTL_SECONDS ? parseInt(process.env.LOCAL_CACHE_TTL_SECONDS, 10) : 30; // seconds

class LocalCache {
  constructor(max = DEFAULT_MAX, ttl = DEFAULT_TTL) {
    this.max = max;
    this.ttl = ttl * 1000;
    this.map = new Map(); // key -> { value, expires }
  }

  _isExpired(entry) {
    return !entry || (entry.expires && Date.now() > entry.expires);
  }

  // 命中一律返回深拷贝：调用方会原地修改返回对象（rewriteUrlsInObject、
  // like_count/is_liked 回写等）。共享引用会把某个用户请求的结果串进缓存，
  // 泄露给后续不同用户的请求（跨请求数据串写）。
  _clone(value) {
    if (value === null || typeof value !== 'object') return value;
    try {
      return structuredClone(value);
    } catch {
      try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
    }
  }

  // allowStale: if true, return value even if expired (stale) instead of deleting
  get(key, allowStale = false) {
    try {
      const e = this.map.get(key);
      if (!e) return null;
      if (this._isExpired(e)) {
        if (allowStale) {
          // move to recent position but keep expired marker
          this.map.delete(key);
          this.map.set(key, e);
          return this._clone(e.value);
        }
        this.map.delete(key);
        return null;
      }
      // refresh recency by re-inserting
      this.map.delete(key);
      this.map.set(key, e);
      return this._clone(e.value);
    } catch (err) {
      console.warn('localCache.get error', err && err.message ? err.message : err);
      return null;
    }
  }

  set(key, value, ttlSeconds = null) {
    try {
      const ttl = ttlSeconds ? ttlSeconds * 1000 : this.ttl;
      const entry = { value, expires: ttl > 0 ? Date.now() + ttl : null };
      if (this.map.has(key)) this.map.delete(key);
      this.map.set(key, entry);
      // evict oldest if over size
      while (this.map.size > this.max) {
        const oldestKey = this.map.keys().next().value;
        this.map.delete(oldestKey);
      }
      return true;
    } catch (e) {
      console.warn('localCache.set error', e && e.message ? e.message : e);
      return false;
    }
  }

  del(key) {
    try {
      return this.map.delete(key);
    } catch (e) {
      console.warn('localCache.del error', e && e.message ? e.message : e);
      return false;
    }
  }

  delPrefix(prefix) {
    try {
      const toDelete = [];
      for (const k of this.map.keys()) {
        if (k && k.startsWith(prefix)) toDelete.push(k);
      }
      for (const k of toDelete) this.map.delete(k);
      return toDelete.length;
    } catch (e) {
      console.warn('localCache.delPrefix error', e && e.message ? e.message : e);
      return 0;
    }
  }

  clear() {
    this.map.clear();
  }
}

const defaultCache = new LocalCache();
export default defaultCache;
