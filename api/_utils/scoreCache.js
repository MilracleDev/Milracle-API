import cache from './cache.js';
import redis from './redis.js';
import localCache from './localCache.js';

/**
 * Invalidate score-related caches across Redis and in-process localCache.
 */
export async function invalidateScoreCaches({ userId = null, chartId = null, includeRecent = true, includeAllUsers = false } = {}) {
  const tasks = [];

  if (includeRecent) {
    tasks.push(cache.invalidatePattern('scores:recent*'));
  }
  if (chartId) {
    tasks.push(cache.del(redis.key(`scores:leaderboard:chart:${chartId}`)));
    tasks.push(cache.invalidatePattern(`scores:leaderboard:chart:${chartId}:*`));
  }
  if (includeAllUsers) {
    tasks.push(cache.invalidatePattern('scores:user:*'));
  } else if (userId) {
    tasks.push(cache.del(redis.key(`scores:user:${userId}`)));
    tasks.push(cache.invalidatePattern(`scores:user:${userId}:*`));
  }

  await Promise.allSettled(tasks);

  try {
    if (includeAllUsers) {
      localCache.delPrefix('scores:');
    } else {
      if (includeRecent) localCache.delPrefix('scores:recent');
      if (chartId) localCache.delPrefix(`scores:leaderboard:chart:${chartId}`);
      if (userId) localCache.delPrefix(`scores:user:${userId}`);
    }
  } catch { /* best-effort */ }
}
