import cache from './cache.js';
import redis from './redis.js';
import localCache from './localCache.js';

// v4: charts now carry meta_url / extra_url / assets_manifest and list returns
// meta_url; bump so v3 cached payloads (without these fields) are discarded.
export const CHARTS_CACHE_VERSION = 'v4';

export function chartDetailCacheKey(chartId) {
  return redis.key(`charts:detail:${CHARTS_CACHE_VERSION}:${chartId}`);
}

export function legacyChartDetailCacheKey(chartId) {
  return redis.key(`charts:detail:${chartId}`);
}

export function chartHistoryCacheKey(chartId) {
  return redis.key(`charts:history:${chartId}`);
}

export async function invalidateChartCaches(chartId, { includeLists = true, includeDetail = true, includeHistory = true } = {}) {
  if (includeLists) {
    await cache.invalidatePattern('charts:list:*');
    try { localCache.delPrefix('charts:list:'); } catch { /* ignore local cache errors */ }
  }

  const keys = [];
  if (chartId && includeDetail) {
    keys.push(chartDetailCacheKey(chartId), legacyChartDetailCacheKey(chartId));
  }
  if (chartId && includeHistory) {
    keys.push(chartHistoryCacheKey(chartId));
  }

  for (const key of keys) {
    await cache.del(key);
    try { localCache.del(key); } catch { /* ignore local cache errors */ }
  }
}
