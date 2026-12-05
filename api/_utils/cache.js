import redis from './redis.js';

const DEFAULT_TTL = process.env.REDIS_CACHE_TTL_SECONDS ? parseInt(process.env.REDIS_CACHE_TTL_SECONDS, 10) : 24 * 60 * 60; // 24h
const MAX_ITEMS = process.env.REDIS_CACHE_MAX_ITEMS ? parseInt(process.env.REDIS_CACHE_MAX_ITEMS, 10) : 10000;
const DEFAULT_GET_TIMEOUT_MS = process.env.CACHE_GET_TIMEOUT_MS ? parseInt(process.env.CACHE_GET_TIMEOUT_MS, 10) : 600;
const DEFAULT_SET_TIMEOUT_MS = process.env.CACHE_SET_TIMEOUT_MS ? parseInt(process.env.CACHE_SET_TIMEOUT_MS, 10) : 1000;

const INDEX_KEY = () => redis.key('cache:index');
const inflightMap = new Map();

function withTimeout(promise, ms, label) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Deduplicates concurrent in-process cache-miss computations for the same key.
 */
export function singleflight(key, fn) {
  if (inflightMap.has(key)) return inflightMap.get(key);
  const p = Promise.resolve().then(fn).finally(() => {
    if (inflightMap.get(key) === p) inflightMap.delete(key);
  });
  inflightMap.set(key, p);
  return p;
}

async function get(key, opts = {}) {
  const SLOW_MS = process.env.CACHE_SLOW_MS ? parseInt(process.env.CACHE_SLOW_MS, 10) : 100;
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : DEFAULT_GET_TIMEOUT_MS;
  const start = Date.now();
  try {
    const v = await withTimeout(redis.get(key), timeoutMs, `redis.get(${key})`);
    const ms = Date.now() - start;
    if (ms > SLOW_MS) console.info(`[timing:redis] GET ${key} ${ms}ms`);
    if (!v) return null;
    return JSON.parse(v);
  } catch (e) {
    console.warn('Cache get error for', key, e && e.message ? e.message : e);
    return null;
  }
}

async function set(key, value, ttlSeconds = DEFAULT_TTL) {
  const SLOW_MS = process.env.CACHE_SLOW_MS ? parseInt(process.env.CACHE_SLOW_MS, 10) : 100;
  const start = Date.now();
  try {
    const payload = JSON.stringify(value);
    const idx = INDEX_KEY();
    const score = Date.now();

    // Pipeline SET + ZADD + ZCARD into a single Redis round trip instead of 3 sequential RTTs.
    const pipeline = redis.pipeline();
    if (ttlSeconds && ttlSeconds > 0) {
      pipeline.set(key, payload, 'EX', ttlSeconds);
    } else {
      pipeline.set(key, payload);
    }
    pipeline.zadd(idx, score, key);
    if (MAX_ITEMS && MAX_ITEMS > 0) {
      pipeline.zcard(idx);
    }

    const results = await withTimeout(pipeline.exec(), DEFAULT_SET_TIMEOUT_MS, `redis.set(${key})`);

    // Evict oldest items if over MAX_ITEMS
    if (MAX_ITEMS && MAX_ITEMS > 0 && Array.isArray(results)) {
      const zcardRes = results[2];
      const count = zcardRes && !zcardRes[0] ? Number(zcardRes[1]) : 0;
      if (count > MAX_ITEMS) {
        try {
          const toRemove = await redis.zrange(idx, 0, count - MAX_ITEMS - 1);
          if (toRemove && toRemove.length) {
            const evictPipe = redis.pipeline();
            evictPipe.zrem(idx, ...toRemove);
            evictPipe.del(...toRemove);
            await evictPipe.exec();
            console.info('Cache eviction: removed', toRemove.length, 'old items');
          }
        } catch (e) {
          console.warn('Cache eviction error:', e && e.message ? e.message : e);
        }
      }
    }

    const ms = Date.now() - start;
    if (ms > SLOW_MS) console.info(`[timing:redis] SET ${key} ${ms}ms`);
  } catch (e) {
    console.warn('Cache set failed for', key, e && e.message ? e.message : e);
  }
}

async function del(key) {
  try {
    const pipeline = redis.pipeline();
    pipeline.del(key);
    pipeline.zrem(INDEX_KEY(), key);
    await withTimeout(pipeline.exec(), DEFAULT_SET_TIMEOUT_MS, `redis.del(${key})`);
  } catch (e) {
    console.warn('Cache del failed for', key, e && e.message ? e.message : e);
  }
}

async function invalidatePattern(pattern) {
  // pattern provided WITHOUT prefix; we'll apply redis.key
  const fullPattern = redis.key(pattern);
  try {
    const batchSize = 100;
    let cursor = '0';
    do {
      const [nextCursor, keys] = await withTimeout(
        redis.scan(cursor, 'MATCH', fullPattern, 'COUNT', batchSize),
        DEFAULT_SET_TIMEOUT_MS,
        `redis.scan(${fullPattern})`
      );
      cursor = nextCursor;
      if (keys.length) {
        const pipeline = redis.pipeline();
        pipeline.del(...keys);
        pipeline.zrem(INDEX_KEY(), ...keys);
        await pipeline.exec();
      }
    } while (cursor !== '0');
  } catch (e) {
    console.warn('invalidatePattern failed for', pattern, e && e.message ? e.message : e);
  }
}

async function fetchOrSet(key, fetchFn, ttlSeconds = DEFAULT_TTL) {
  const cached = await get(key);
  if (cached !== null) return cached;
  const value = await singleflight(key, fetchFn);
  if (typeof value !== 'undefined' && value !== null) {
    await set(key, value, ttlSeconds);
  }
  return value;
}

export default {
  get,
  set,
  del,
  invalidatePattern,
  fetchOrSet,
  singleflight,
};
