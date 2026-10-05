import redis from './redis.js';

const DEFAULT_TTL = process.env.REDIS_CACHE_TTL_SECONDS ? parseInt(process.env.REDIS_CACHE_TTL_SECONDS, 10) : 24 * 60 * 60; // 24h
const MAX_ITEMS = process.env.REDIS_CACHE_MAX_ITEMS ? parseInt(process.env.REDIS_CACHE_MAX_ITEMS, 10) : 10000;

const INDEX_KEY = () => redis.key('cache:index');

async function get(key) {
  const SLOW_MS = process.env.CACHE_SLOW_MS ? parseInt(process.env.CACHE_SLOW_MS, 10) : 100;
  const start = Date.now();
  try {
    const v = await redis.get(key);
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
    if (ttlSeconds && ttlSeconds > 0) {
      await redis.set(key, payload, 'EX', ttlSeconds);
    } else {
      await redis.set(key, payload);
    }

    // track creation time in sorted set for eviction
    const idx = INDEX_KEY();
    const score = Date.now();
    try {
      await redis.zadd(idx, score, key);

      // eviction if over MAX_ITEMS
      if (MAX_ITEMS && MAX_ITEMS > 0) {
        const count = await redis.zcard(idx);
        if (count > MAX_ITEMS) {
          const toRemove = await redis.zrange(idx, 0, count - MAX_ITEMS - 1);
          if (toRemove && toRemove.length) {
            // Remove from index and delete keys
            const pipeline = redis.pipeline();
            pipeline.zrem(idx, ...toRemove);
            for (const k of toRemove) pipeline.del(k);
            await pipeline.exec();
            console.info('Cache eviction: removed', toRemove.length, 'old items');
          }
        }
      }
    } catch (e) {
      // Indexing/eviction shouldn't fail the main set operation
      console.warn('Cache index/evict error:', e && e.message ? e.message : e);
    }

    const ms = Date.now() - start;
    if (ms > SLOW_MS) console.info(`[timing:redis] SET ${key} ${ms}ms`);
  } catch (e) {
    console.warn('Cache set failed for', key, e && e.message ? e.message : e);
  }
}

async function del(key) {
  try {
    await redis.del(key);
    await redis.zrem(INDEX_KEY(), key);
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
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', fullPattern, 'COUNT', batchSize);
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
  const value = await fetchFn();
  if (typeof value !== 'undefined') {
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
};
