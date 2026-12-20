import logger from '../_utils/logger.js';
/* eslint-env node */
import { sql } from '../_utils/db.js';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../_utils/config.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import redis from '../_utils/redis.js';
import cache, { singleflight } from '../_utils/cache.js';
import localCache from '../_utils/localCache.js';
import { invalidateScoreCaches } from '../_utils/scoreCache.js';

// Handle all scores-related endpoints: /api/v2/scores?action=recent|leaderboard|user|upload
// Also hosts rewritten multiplayer room routes (/api/v2/rooms -> /api/v2/scores?__route=rooms)
// to stay within Vercel Hobby's 12 Serverless Function deployment cap.
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';
import roomsHandler from '../_utils/roomsHandler.js';

const PUBLIC_CACHE_CONTROL = 'public, max-age=15, stale-while-revalidate=60';

function parsePagination(query, defaultLimit, maxLimit) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const rawLimit = parseInt(query.limit, 10);
  const limit = Math.min(maxLimit, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}

function calculateRankAndReality(score, levelStr, perfect_big, perfect_small, great, good, bad, miss) {
  let rank = 'F';
  if (score >= 1000000 && score <= 1010000) rank = 'M';
  else if (score >= 950000 && score < 1000000) rank = 'SS';
  else if (score >= 850000 && score < 950000) rank = 'S';
  else if (score >= 750000 && score < 850000) rank = 'A';
  else if (score >= 650000 && score < 750000) rank = 'B';
  else if (score >= 600000 && score < 650000) rank = 'C';

  let achievement = null;
  const totalNotes = perfect_big + perfect_small + great + good + bad + miss;

  if (score === 1010000 && perfect_big === totalNotes && totalNotes > 0) {
    achievement = 'R';
  } else if (bad === 0 && miss === 0 && (perfect_big + perfect_small) === totalNotes && totalNotes > 0 && score < 1010000) {
    achievement = 'AP';
  } else if (bad === 0 && miss === 0 && totalNotes > 0 && !achievement) {
    achievement = 'FC';
  }

  let level = parseFloat(levelStr);
  if (String(levelStr || '').includes('+')) {
    level = Math.floor(level) + 0.5;
  }

  let reality = 0;
  if (rank === 'M') {
    reality = level + 1.5;
  } else if (rank === 'SS') {
    const ratio = (score - 950000) / 50000;
    reality = level + 1.0 + (ratio * 0.5);
  } else if (rank === 'S') {
    const ratio = (score - 850000) / 100000;
    reality = level + (ratio * 1.0);
  } else if (rank === 'A') {
    const ratio = (score - 750000) / 100000;
    reality = level * 0.67 * ratio;
  } else if (rank === 'B') {
    const ratio = (score - 650000) / 100000;
    reality = level * 0.25 * ratio;
  } else {
    reality = 0;
  }

  reality = Math.round(reality * 100) / 100;
  return { rank, reality, achievement };
}

/**
 * Shared two-tier cache + stale-while-revalidate + singleflight reader for score lists.
 */
async function serveCachedScoreList({ res, cacheKey, redisTtl, localTtl = 30, label, loader }) {
  try {
    const localStart = Date.now();
    const localHit = localCache.get(cacheKey);
    const localMs = Date.now() - localStart;
    if (localHit !== null) {
      logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms hit`);
      res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
      return res.status(200).json({ data: localHit });
    }
    logger.info(`[timing:phase] scores local_cache_get ${cacheKey} ${localMs}ms miss`);
  } catch (e) {
    console.warn('scores: local cache check failed', e && e.message ? e.message : e);
  }

  const cacheGetStart = Date.now();
  const cached = await cache.get(cacheKey);
  const cacheGetMs = Date.now() - cacheGetStart;
  logger.info(`[timing:phase] scores cache_get ${cacheKey} ${cacheGetMs}ms ${cached !== null ? 'hit' : 'miss'}`);

  const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
  if (cached === null && cacheGetMs > STALE_THRESHOLD_MS) {
    const stale = localCache.get(cacheKey, true);
    if (stale !== null) {
      singleflight(`refresh:${cacheKey}`, async () => {
        try {
          const fresh = await loader();
          await cache.set(cacheKey, fresh, redisTtl);
          try { localCache.set(cacheKey, fresh, localTtl); } catch { /* best-effort */ }
          logger.info(`scores: background refreshed ${label}`, cacheKey);
        } catch { /* ignore */ }
      });

      logger.log(`scores: serving stale ${label} due to slow redis`, cacheKey);
      res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
      return res.status(200).json({ data: stale });
    }
  }

  if (cached !== null) {
    try { localCache.set(cacheKey, cached, localTtl); } catch { /* best-effort */ }
    res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
    return res.status(200).json({ data: cached });
  }

  const payload = await singleflight(cacheKey, async () => {
    const rows = await loader();
    await cache.set(cacheKey, rows, redisTtl);
    return rows;
  });

  try { localCache.set(cacheKey, payload, localTtl); } catch { /* best-effort */ }
  res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
  return res.status(200).json({ data: payload });
}

export default async function handler(req, res) {
  const routeParam = Array.isArray(req.query?.__route) ? req.query.__route[0] : req.query?.__route;
  if (routeParam === 'rooms' || (typeof req.url === 'string' && req.url.startsWith('/api/v2/rooms'))) {
    return roomsHandler(req, res);
  }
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
    // GET /api/v2/scores?action=recent&page=1&limit=50
    try {
      const { page, limit, offset } = parsePagination(req.query, 50, 100);
      const cacheKey = redis.key(`scores:recent:p${page}:l${limit}`);
      return await serveCachedScoreList({
        res,
        cacheKey,
        redisTtl: 30,
        localTtl: 15,
        label: 'recent list',
        loader: async () => {
          const { rows } = await sql.query(
            `SELECT s.id, s.score, s.acc, s.rank, s.reality, s.achievement, s.created_at,
                    u.username,
                    c.title as chart_title
             FROM Scores s
             JOIN Users u ON s.user_id = u.id
             JOIN Charts c ON s.chart_id = c.id
             ORDER BY s.created_at DESC
             LIMIT $1 OFFSET $2`,
            [limit, offset]
          );
          return rows;
        },
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'leaderboard') {
    // GET /api/v2/scores?action=leaderboard&chartId=123&page=1&limit=100
    if (!chartId) {
      return res.status(400).json({ error: 'Chart ID is required' });
    }

    try {
      const { page, limit, offset } = parsePagination(req.query, 100, 200);
      const cacheKey = redis.key(`scores:leaderboard:chart:${chartId}:p${page}:l${limit}`);
      return await serveCachedScoreList({
        res,
        cacheKey,
        redisTtl: 60,
        localTtl: 30,
        label: 'leaderboard',
        loader: async () => {
          const { rows } = await sql.query(
            `SELECT s.score, s.acc, s.rank, s.reality, s.achievement, u.username, s.created_at
             FROM Scores s
             JOIN Users u ON s.user_id = u.id
             WHERE s.chart_id = $1
             ORDER BY s.score DESC, s.created_at ASC
             LIMIT $2 OFFSET $3`,
            [chartId, limit, offset]
          );
          return rows;
        },
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'user') {
    // GET /api/v2/scores?action=user&user_id=123&page=1&limit=50
    if (!user_id) return res.status(400).json({ error: 'User ID required' });

    try {
      const { page, limit, offset } = parsePagination(req.query, 50, 200);
      const cacheKey = redis.key(`scores:user:${user_id}:p${page}:l${limit}`);
      return await serveCachedScoreList({
        res,
        cacheKey,
        redisTtl: 60,
        localTtl: 30,
        label: 'user scores',
        loader: async () => {
          const { rows } = await sql.query(
            `SELECT s.id, s.score, s.acc, s.rank, s.reality, s.achievement, s.created_at,
                    c.title as chart_title, c.cover_url
             FROM Scores s
             JOIN Charts c ON s.chart_id = c.id
             WHERE s.user_id = $1
             ORDER BY s.created_at DESC
             LIMIT $2 OFFSET $3`,
            [user_id, limit, offset]
          );
          rows.forEach(rewriteUrlsInObject);
          return rows;
        },
      });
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

      // Invalidate leaderboard, recent, and user caches for freshness
      try {
        await invalidateScoreCaches({ userId, chartId, includeRecent: true });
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
