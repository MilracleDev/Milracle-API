import logger from '../_utils/logger.js';
/* eslint-env node */
import { sql } from '@vercel/postgres';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../_utils/config.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import redis from '../_utils/redis.js';

// Handle all scores-related endpoints: /api/v2/scores?action=recent|leaderboard|user|upload
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  attachTiming(req, res, 'scores');
  let { action, chartId, user_id } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // Parse JSON body if needed
  if (!req.body && req.headers['content-type']?.includes('application/json')) {
    let body = '';
    await new Promise((resolve) => {
      req.on('data', chunk => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          req.body = body ? JSON.parse(body) : {};
        } catch {
          req.body = {};
        }
        resolve();
      });
    });
  }

  if (action === 'recent') {
    // GET /api/v2/scores?action=recent
    try {
      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = redis.key('scores:recent');

      // fast local cache
      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) { console.warn('scores: local cache check failed', e && e.message ? e.message : e); }

      // remote cache check
      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      logger.info(`[timing:phase] scores cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          // background refresh
          (async () => {
            try {
              const { rows } = await sql`
                SELECT s.id, s.score, s.acc, s.rank, s.reality, s.achievement, s.created_at,
                       u.username,
                       c.title as chart_title
                FROM Scores s
                JOIN Users u ON s.user_id = u.id
                JOIN Charts c ON s.chart_id = c.id
                ORDER BY s.created_at DESC
                LIMIT 50;
              `;
              await cache.set(cacheKey, rows, 30);
              try { localCache.set(cacheKey, rows, 30); } catch { /* best-effort: ignore */ }
              logger.info('scores: background refreshed recent list', cacheKey);
            } catch { /* ignore */ }
          })();

          logger.log('scores: serving stale recent due to slow redis', cacheKey);
          return res.status(200).json({ data: stale });
        }
      }

      if (cached) {
        try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
        return res.status(200).json({ data: cached });
      }

      const payload = await cache.fetchOrSet(cacheKey, async () => {
        const { rows } = await sql`
          SELECT s.id, s.score, s.acc, s.rank, s.reality, s.achievement, s.created_at,
                 u.username,
                 c.title as chart_title
          FROM Scores s
          JOIN Users u ON s.user_id = u.id
          JOIN Charts c ON s.chart_id = c.id
          ORDER BY s.created_at DESC
          LIMIT 50;
        `;
        return rows;
      }, 30); // short-lived cache

      try { localCache.set(cacheKey, payload, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json({ data: payload });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'leaderboard') {
    // GET /api/v2/scores?action=leaderboard&chartId=123
    if (!chartId) {
      return res.status(400).json({ error: 'Chart ID is required' });
    }

    try {
      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = redis.key(`scores:leaderboard:chart:${chartId}`);

      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) { console.warn('scores: local cache check failed', e && e.message ? e.message : e); }

      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      logger.info(`[timing:phase] scores cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);
      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          (async () => {
            try {
              const { rows } = await sql`
                SELECT s.score, s.acc, s.rank, s.reality, s.achievement, u.username, s.created_at
                FROM Scores s
                JOIN Users u ON s.user_id = u.id
                WHERE s.chart_id = ${chartId}
                ORDER BY s.score DESC, s.created_at ASC
                LIMIT 100;
              `;
              await cache.set(cacheKey, rows, 60);
              try { localCache.set(cacheKey, rows, 30); } catch { /* best-effort: ignore */ }
              logger.info('scores: background refreshed leaderboard', cacheKey);
            } catch { /* ignore */ }
          })();

          logger.log('scores: serving stale leaderboard due to slow redis', cacheKey);
          return res.status(200).json({ data: stale });
        }
      }

      if (cached) {
        try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
        return res.status(200).json({ data: cached });
      }

      const payload = await cache.fetchOrSet(cacheKey, async () => {
        const { rows } = await sql`
          SELECT s.score, s.acc, s.rank, s.reality, s.achievement, u.username, s.created_at
          FROM Scores s
          JOIN Users u ON s.user_id = u.id
          WHERE s.chart_id = ${chartId}
          ORDER BY s.score DESC, s.created_at ASC
          LIMIT 100;
        `;
        return rows;
      }, 60);

      try { localCache.set(cacheKey, payload, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json({ data: payload });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'user') {
    // GET /api/v2/scores?action=user&user_id=123
    if (!user_id) return res.status(400).json({ error: 'User ID required' });

    try {
      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = redis.key(`scores:user:${user_id}`);

      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) { console.warn('scores: local cache check failed', e && e.message ? e.message : e); }

      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      logger.info(`[timing:phase] scores cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          (async () => {
            try {
              const { rows } = await sql`
                SELECT s.id, s.score, s.acc, s.rank, s.reality, s.achievement, s.created_at,
                       c.title as chart_title, c.cover_url
                FROM Scores s
                JOIN Charts c ON s.chart_id = c.id
                WHERE s.user_id = ${user_id}
                ORDER BY s.created_at DESC
              `;
              rows.forEach(rewriteUrlsInObject);
              await cache.set(cacheKey, rows, 60);
              try { localCache.set(cacheKey, rows, 30); } catch { /* best-effort: ignore */ }
              logger.info('scores: background refreshed user scores', cacheKey);
            } catch { /* ignore */ }
          })();

          logger.log('scores: serving stale user scores due to slow redis', cacheKey);
          return res.status(200).json({ data: stale });
        }
      }

      if (cached) {
        try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
        return res.status(200).json({ data: cached });
      }

      const payload = await cache.fetchOrSet(cacheKey, async () => {
        const { rows } = await sql`
          SELECT s.id, s.score, s.acc, s.rank, s.reality, s.achievement, s.created_at,
                 c.title as chart_title, c.cover_url
          FROM Scores s
          JOIN Charts c ON s.chart_id = c.id
          WHERE s.user_id = ${user_id}
          ORDER BY s.created_at DESC
        `;
        rows.forEach(rewriteUrlsInObject);
        return rows;
      }, 60);

      try { localCache.set(cacheKey, payload, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json({ data: payload });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'upload') {
    // POST /api/v2/scores?action=upload
    if (req.method !== 'POST') return res.status(405).end();

    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: 'No token provided' });

    const token = authHeader.split(' ')[1];
    let userId;

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      userId = decoded.id;
    } catch { return res.status(401).json({ error: 'Invalid token' }); }

    const {
      chartId,
      score,
      acc,
      perfect_big = 0,
      perfect_small = 0,
      great = 0,
      good = 0,
      bad = 0,
      miss = 0,
      max_combo = 0
    } = req.body;

    if (!chartId || score === undefined || acc === undefined) {
      return res.status(400).json({ error: 'Chart ID, score, and accuracy are required' });
    }

    // Validate score range
    if (score < 0 || score > 1010000) {
      return res.status(400).json({ error: 'Score must be between 0 and 1010000' });
    }

    try {
      const { rows: chartRows } = await sql`SELECT level FROM Charts WHERE id = ${chartId}`;
      if (chartRows.length === 0) {
        return res.status(404).json({ error: 'Chart not found' });
      }

      const levelStr = chartRows[0].level;

      function calculateRankAndReality(score, levelStr, perfect_big, perfect_small, great, good, bad, miss) {
        // Determine rank based on score ranges
        let rank = 'F';
        if (score >= 1000000 && score <= 1010000) rank = 'M'; // Milthm
        else if (score >= 950000 && score < 1000000) rank = 'SS';
        else if (score >= 850000 && score < 950000) rank = 'S';
        else if (score >= 750000 && score < 850000) rank = 'A';
        else if (score >= 650000 && score < 750000) rank = 'B';
        else if (score >= 600000 && score < 650000) rank = 'C';

        // Determine special achievements
        let achievement = null;
        const totalNotes = perfect_big + perfect_small + great + good + bad + miss;

        if (score === 1010000 && perfect_big === totalNotes && totalNotes > 0) {
          achievement = 'R'; // Rhythm of Rain - 所有音符均为大Perfect
        } else if (bad === 0 && miss === 0 && (perfect_big + perfect_small) === totalNotes && totalNotes > 0 && score < 1010000) {
          achievement = 'AP'; // All Perfect - 所有音符均为Perfect且未达成R评
        } else if (bad === 0 && miss === 0 && totalNotes > 0 && !achievement) {
          achievement = 'FC'; // Full Combo - 所有音符均无Bad/Miss判定且未AP
        }

        // Parse level (e.g., "12", "12+")
        let level = parseFloat(levelStr);
        if (levelStr.includes('+')) {
          level = Math.floor(level) + 0.5;
        }

        // Calculate Reality based on rank
        let reality = 0;
        if (rank === 'M') {
          // Milthm: 谱面难度等级+1.5
          reality = level + 1.5;
        } else if (rank === 'SS') {
          // SS: 谱面难度等级+ 1~1.5
          // 线性插值: 950000 → +1.0, 1000000 → +1.5
          const ratio = (score - 950000) / 50000; // 0 to 1
          reality = level + 1.0 + (ratio * 0.5);
        } else if (rank === 'S') {
          // S: 谱面难度等级+ 0~1
          const ratio = (score - 850000) / 100000;
          reality = level + (ratio * 1.0);
        } else if (rank === 'A') {
          // A: 少于谱面难度等级×67%
          const ratio = (score - 750000) / 100000;
          reality = level * 0.67 * ratio;
        } else if (rank === 'B') {
          // B: 少于谱面难度等级×25%
          const ratio = (score - 650000) / 100000;
          reality = level * 0.25 * ratio;
        } else if (rank === 'C') {
          // C: Reality正好为0
          reality = 0;
        } else {
          // F: 0
          reality = 0;
        }

        // Round to 2 decimal places
        reality = Math.round(reality * 100) / 100;

        return { rank, reality, achievement };
      }

      const { rank, reality, achievement } = calculateRankAndReality(
        score,
        levelStr,
        perfect_big,
        perfect_small,
        great,
        good,
        bad,
        miss
      );

      const { rows } = await sql`
        INSERT INTO Scores (
          user_id, chart_id, score, acc,
          perfect_big, perfect_small, great, good, bad, miss, max_combo,
          rank, reality, achievement
        )
        VALUES (
          ${userId}, ${chartId}, ${score}, ${acc},
          ${perfect_big}, ${perfect_small}, ${great}, ${good}, ${bad}, ${miss}, ${max_combo},
          ${rank}, ${reality}, ${achievement}
        )
        RETURNING *
      `;

      // Invalidate leaderboard and user caches for freshness
      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.del(redis.key(`scores:user:${userId}`));
        await cache.del(redis.key(`scores:leaderboard:chart:${chartId}`));
        await cache.invalidatePattern('scores:recent');
        try { localCache.delPrefix('scores:'); } catch { /* best-effort: ignore */ }
      } catch (e) { console.warn('Cache invalidate after score upload failed', e && e.message ? e.message : e); }

      return res.status(201).json({
        data: rows[0],
        achievement // Return achievement for UI display (R/AP/FC)
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Database error' });
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    return res.status(404).json({ error: 'Invalid action', actionReceived: action, query: req.query });
  }

  return res.status(404).json({ error: 'Invalid action' });
}
