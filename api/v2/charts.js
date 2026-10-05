import { sql } from '@vercel/postgres';
import redis from '../_utils/redis.js';
import { verifyToken } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import logger from '../_utils/logger.js';
import localCache from '../_utils/localCache.js';
import { CHARTS_CACHE_VERSION, chartDetailCacheKey, invalidateChartCaches } from '../_utils/chartCache.js';

// Handle all charts-related endpoints: /api/v2/charts?action=list|detail|delete&id=...
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';


function normalizeChartRow(row) {
  if (!row || typeof row !== 'object') return row;
  if (!Object.prototype.hasOwnProperty.call(row, 'chart_url')) {
    row.chart_url = null;
  }
  if (!Object.prototype.hasOwnProperty.call(row, 'allow_ai_learning')) {
    row.allow_ai_learning = false;
  }
  // Package fields (incremental; legacy rows lack them).
  if (!Object.prototype.hasOwnProperty.call(row, 'meta_url')) {
    row.meta_url = null;
  }
  if (!Object.prototype.hasOwnProperty.call(row, 'extra_url')) {
    row.extra_url = null;
  }
  // assets_manifest is stored as a JSON string in TEXT; materialize to an array.
  if (typeof row.assets_manifest === 'string') {
    try {
      row.assets_manifest = row.assets_manifest ? JSON.parse(row.assets_manifest) : [];
    } catch (e) {
      console.warn('charts: failed to parse assets_manifest, falling back to []', e && e.message ? e.message : e);
      row.assets_manifest = [];
    }
  } else if (!Array.isArray(row.assets_manifest)) {
    row.assets_manifest = [];
  }
  return row;
}

function normalizeChartRows(rows) {
  if (!Array.isArray(rows)) return rows;
  rows.forEach(normalizeChartRow);
  return rows;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  attachTiming(req, res, 'charts');
  let { action, id, sort, page = 1, limit = 20 } = req.query;
  // 分页参数钳制：非数字/负数/超大值会产生 SQL 错误或超大响应
  page = Math.max(1, parseInt(page, 10) || 1);
  limit = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));

  // Be forgiving of malformed URLs like ?action=list?sort=... — strip
  // anything after a second ? so action stays a single token.
  if (action && action.includes('?')) {
    action = action.split('?')[0]
  }

  if (!action || action === 'list') {
    // GET /api/v2/charts?action=list&sort=oldest|newest&page=1&limit=20
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
      const isOldest = sort === 'oldest';
      const offset = (page - 1) * limit;

      // Check if user is authenticated
      let currentUser = null;
      try {
        const authHeader = req.headers.authorization;
        if (authHeader) {
          currentUser = verifyToken(req);
        }
      } catch { /* Not authenticated, that's OK for public charts */ }

      // Build status filter based on user role or explicit query param
      // status param values: 'approved' (default), 'pending', 'all'
      const statusQuery = (req.query.status || '').toLowerCase();
      // Note: @vercel/postgres sql template tag executes immediately, so we cannot compose fragments easily.
      // We will use dynamic query construction.

      let whereClause = "WHERE 1=1";
      const params = [];
      let paramIndex = 1;

      // Optional uploader filter: allow callers to request charts for a specific uploader_id
      // This will be applied whether or not the caller is authenticated, but will still
      // respect status rules below (e.g., non-admins won't see other users' pending charts).
      const uploaderId = req.query.uploader_id ? parseInt(req.query.uploader_id, 10) : null;
      if (uploaderId && !isNaN(uploaderId)) {
        whereClause += ` AND c.uploader_id = $${paramIndex}`;
        params.push(uploaderId);
        paramIndex++;
      }

      // q: server-side search query -> match title/artist/charter/uploader username
      const q = req.query.q ? String(req.query.q).trim() : null;
      if (q) {
        whereClause += ` AND (c.title ILIKE $${paramIndex} OR c.artist ILIKE $${paramIndex} OR c.charter ILIKE $${paramIndex} OR u.username ILIKE $${paramIndex})`;
        params.push('%' + q + '%');
        paramIndex++;
      }

      // published filter: ?published=1 or =0（未发布列表仅特权角色可用，防公开枚举）
      const publishedFilter = typeof req.query.published !== 'undefined' ? req.query.published : null;
      const isPrivilegedViewer = !!(currentUser && (currentUser.role === 'admin' || currentUser.role === 'reviewer' || currentUser.role === 'moderator'));
      if (publishedFilter !== null) {
        if (String(publishedFilter) === '1' || String(publishedFilter).toLowerCase() === 'true') {
          whereClause += ` AND c.published = TRUE`;
        } else if ((String(publishedFilter) === '0' || String(publishedFilter).toLowerCase() === 'false') && isPrivilegedViewer) {
          whereClause += ` AND (c.published IS NULL OR c.published = FALSE)`;
        }
      }

      if (currentUser) {
        if (currentUser.role === 'admin' || currentUser.role === 'reviewer' || currentUser.role === 'moderator') {
          // Admin, reviewer and moderator can see all charts by default. They can also
          // explicitly request a filtered list using ?status=pending or ?status=approved
          if (statusQuery === 'pending') {
            whereClause += " AND c.status = 'pending'";
          } else if (statusQuery === 'approved') {
            whereClause += " AND c.status = 'approved'";
          } else {
            // statusQuery === 'all' or empty => no filter for admin/reviewer/moderator
          }
        } else {
          // Regular users: by default see approved charts and their own charts
          // If they explicitly ask for ?status=pending, only return their own pending charts
          if (statusQuery === 'pending') {
            whereClause += ` AND c.status = 'pending' AND c.uploader_id = $${paramIndex}`;
            params.push(currentUser.id);
            paramIndex++;
          } else if (statusQuery === 'all') {
            // Return all charts uploaded by the user regardless of status
            whereClause += ` AND c.uploader_id = $${paramIndex}`;
            params.push(currentUser.id);
            paramIndex++;
          } else {
            // default behavior: approved charts plus user's own charts (any status)
            whereClause += ` AND (c.status = 'approved' OR c.uploader_id = $${paramIndex})`;
            params.push(currentUser.id);
            paramIndex++;
          }
        }
      } else {
        // Public users only see approved
        whereClause += " AND c.status = 'approved'";
      }

      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = currentUser
        ? redis.key(`charts:list:${CHARTS_CACHE_VERSION}:${currentUser.id}:${currentUser.role}:${isOldest ? 'oldest' : 'newest'}:uploader:${uploaderId || 'all'}:q:${q || ''}:published:${publishedFilter || ''}:${page}:${limit}`)
        : redis.key(`charts:list:${CHARTS_CACHE_VERSION}:public:${isOldest ? 'oldest' : 'newest'}:uploader:${uploaderId || 'all'}:q:${q || ''}:published:${publishedFilter || ''}:${page}:${limit}`);

      try {
        // Try fast local cache first
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms hit`);
          normalizeChartRows(localHit);
          (localHit || []).forEach(rewriteUrlsInObject);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms miss`);

        const cacheGetStart = Date.now();
        const cached = await cache.get(cacheKey);
        const cacheGetMs = Date.now() - cacheGetStart;
        logger.info(`[timing:phase] charts cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

        if (cached !== null) {
          normalizeChartRows(cached);
          (cached || []).forEach(rewriteUrlsInObject);
          try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
          return res.status(200).json({ data: cached });
        }

        // Cache miss -> run DB query
        params.push(limit);
        const limitIdx = paramIndex++;
        params.push(offset);
        const offsetIdx = paramIndex++;

        const orderBy = isOldest ? 'ASC' : 'DESC';

        const queryString = `
            SELECT c.id, c.title, c.artist, c.charter, c.difficulty, c.level, c.bpm, c.cover_url, c.chart_url, c.audio_url, c.meta_url, c.created_at, c.status, c.uploader_id, c.allow_ai_learning, u.username as uploader_name
            FROM charts c
            JOIN users u ON c.uploader_id = u.id
            ${whereClause}
            ORDER BY c.created_at ${orderBy}
            LIMIT $${limitIdx} OFFSET $${offsetIdx};
        `;

        const dbStart = Date.now();
        const { rows } = await sql.query(queryString, params);
        const dbMs = Date.now() - dbStart;
        logger.info(`[timing:phase] charts db_query ${cacheKey} ${dbMs}ms`);

        try { await cache.set(cacheKey, rows); try { localCache.set(cacheKey, rows, 30); } catch { /* best-effort: ignore */ } } catch (e) { console.warn('Cache set failed for', cacheKey, e && e.message ? e.message : e); }

        normalizeChartRows(rows);
        rows.forEach(rewriteUrlsInObject);
        return res.status(200).json({ data: rows });
      } catch (error) {
        console.error('charts:list error:', error);
        // In development return the actual error message to help debugging.
        if (process.env.NODE_ENV !== 'production') {
          return res.status(500).json({ error: error.message || String(error) });
        }
        return res.status(500).json({ error: 'Internal Server Error' });
      }
    } catch (error) {
      console.error('charts:list error:', error);
      // In development return the actual error message to help debugging.
      if (process.env.NODE_ENV !== 'production') {
        return res.status(500).json({ error: error.message || String(error) });
      }
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'detail') {
    // GET /api/v2/charts?action=detail&id=123
    if (req.method !== 'GET') {
      return res.status(405).end();
    }

    if (!id) {
      return res.status(400).json({ error: 'Chart ID is required' });
    }

    try {
      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKeyDetail = chartDetailCacheKey(id);
      let chart = null;
      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKeyDetail);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] charts detail local_cache_get ${cacheKeyDetail} ${localMs}ms hit`);
          chart = localHit;
        } else {
          logger.info(`[timing:phase] charts detail local_cache_get ${cacheKeyDetail} ${localMs}ms miss`);
          const cacheGetStart = Date.now();
          const cached = await cache.get(cacheKeyDetail);
          const cacheGetMs = Date.now() - cacheGetStart;
          logger.info(`[timing:phase] charts detail cache_get ${cacheKeyDetail} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);
          if (cached !== null) {
            chart = cached;
            try { localCache.set(cacheKeyDetail, cached, 30); } catch { /* best-effort: ignore */ }
          } else {
            const dbStart = Date.now();
            const { rows } = await sql`
              SELECT c.*, u.username as uploader_name, u.avatar_url as uploader_avatar
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              WHERE c.id = ${id}
            `;
            const dbMs = Date.now() - dbStart;
            logger.info(`[timing:phase] charts detail db_query ${cacheKeyDetail} ${dbMs}ms`);
            if (rows.length === 0) return res.status(404).json({ error: 'Chart not found' });
            chart = rows[0];
            try { await cache.set(cacheKeyDetail, chart); try { localCache.set(cacheKeyDetail, chart, 30); } catch { /* best-effort: ignore */ } } catch (e) { console.warn('Cache set failed for charts:detail', e && e.message ? e.message : e); }
          }
        }
      } catch (e) {
        console.warn('charts:detail timing instrumentation error', e && e.message ? e.message : e);
        // fallback to previous behavior
        const cache2 = (await import('../_utils/cache.js')).default;
        const cacheKeyDetail2 = redis.key(`charts:detail:${id}`);
        chart = await cache2.fetchOrSet(cacheKeyDetail2, async () => {
          const { rows } = await sql`
            SELECT c.*, u.username as uploader_name, u.avatar_url as uploader_avatar
            FROM Charts c
            LEFT JOIN Users u ON c.uploader_id = u.id
            WHERE c.id = ${id}
          `;
          if (rows.length === 0) return null;
          return rows[0];
        });
      }

      if (!chart) {
        return res.status(404).json({ error: 'Chart not found' });
      }

      normalizeChartRow(chart);

      // Check permission for pending/rejected charts
      let currentUser = null;
      try {
        const authHeader = req.headers.authorization;
        if (authHeader) {
          currentUser = verifyToken(req);
        }
      } catch { /* Not authenticated, that's OK */ }

      if (chart.status !== 'approved') {
        if (!currentUser) {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        // Only uploader, admin, reviewer, or moderator can see non-approved charts
        if (currentUser.role !== 'admin' &&
            currentUser.role !== 'reviewer' &&
            currentUser.role !== 'moderator' &&
            currentUser.id !== chart.uploader_id) {
          return res.status(404).json({ error: 'Chart not found' });
        }
      }

      // Get like count and check if current user has liked
      // Check if chartlikes table exists first
      try {
        const { rows: tableCheck } = await sql`
          SELECT EXISTS (
            SELECT FROM information_schema.tables 
            WHERE table_schema = 'public' 
            AND table_name = 'chartlikes'
          ) as exists
        `;
        
        if (tableCheck[0]?.exists) {
          const { rows: likeCountRows } = await sql`
            SELECT COUNT(*) as count FROM chartlikes WHERE chart_id = ${id}
          `;
          chart.like_count = parseInt(likeCountRows[0]?.count || 0, 10);

          // Check if current user has liked this chart
          chart.is_liked = false;
          if (currentUser) {
            const { rows: likeRows } = await sql`
              SELECT 1 FROM chartlikes WHERE chart_id = ${id} AND user_id = ${currentUser.id} LIMIT 1
            `;
            chart.is_liked = likeRows.length > 0;
          }
        } else {
          // Table doesn't exist yet, set defaults
          chart.like_count = 0;
          chart.is_liked = false;
        }
      } catch (e) {
        // If table doesn't exist or any error, set defaults
        console.warn('chartlikes table check failed, using defaults:', e.message || e);
        chart.like_count = 0;
        chart.is_liked = false;
      }

      // Apply runtime CDN rewrite to the returned chart object
      rewriteUrlsInObject(chart);
      return res.status(200).json({ data: chart });
    } catch (error) {
      console.error('charts:detail error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  // GET history/audit for a chart: votes, publish requests, and creation event
  if (action === 'history') {
    if (req.method !== 'GET') return res.status(405).end();
    if (!id) return res.status(400).json({ error: 'Chart ID is required' });
    try {
      // Ensure chart exists before attempting to cache
      const { rows: chartRows } = await sql`SELECT id, created_at, uploader_id FROM Charts WHERE id = ${id}`;
      if (!chartRows || chartRows.length === 0) return res.status(404).json({ error: 'Chart not found' });

      const cache = (await import('../_utils/cache.js')).default;
      const cacheKey = redis.key(`charts:history:${id}`);

      // Fast path: return from in-process cache if available
      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) {
        console.warn('charts: local cache check failed', e && e.message ? e.message : e);
      }

      const events = await cache.fetchOrSet(cacheKey, async () => {
        // 1) votes
        const { rows: votes } = await sql`
          SELECT v.vote, v.created_at, v.voter_id, u.username as voter_name
          FROM ChartVotes v
          JOIN Users u ON u.id = v.voter_id
          WHERE v.chart_id = ${id}
          ORDER BY v.created_at ASC
        `;

        // 2) publish requests
        const { rows: prs } = await sql`
          SELECT pr.id, pr.requested_by, ru.username as requester_name, pr.requested_at, pr.processed, pr.processed_by, pu.username as processed_by_name, pr.processed_at, pr.approved
          FROM PublishRequests pr
          LEFT JOIN Users ru ON ru.id = pr.requested_by
          LEFT JOIN Users pu ON pu.id = pr.processed_by
          WHERE pr.chart_id = ${id}
          ORDER BY pr.requested_at ASC
        `;

        // Build unified events array
        const evts = [];
        // creation event (use the chart row we queried above)
        const chartInfo = chartRows[0];
        evts.push({ type: 'upload', ts: chartInfo.created_at, actor_id: chartInfo.uploader_id, detail: 'Chart uploaded' });

        for (const v of votes) {
          evts.push({ type: 'vote', ts: v.created_at, actor_id: v.voter_id, actor_name: v.voter_name, detail: v.vote });
        }

        for (const p of prs) {
          evts.push({ type: 'publish_request', ts: p.requested_at, actor_id: p.requested_by, actor_name: p.requester_name, detail: { requestId: p.id } });
          if (p.processed) {
            evts.push({ type: 'publish_processed', ts: p.processed_at, actor_id: p.processed_by, actor_name: p.processed_by_name, detail: { requestId: p.id, approved: p.approved } });
          }
        }

        // sort by timestamp
        evts.sort((a, b) => new Date(a.ts) - new Date(b.ts));
        return evts;
      }, 300); // cache for 300s (5 minutes)

      try { localCache.set(cacheKey, events, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json({ data: events });
    } catch (error) {
      console.error('charts:history error', error);
      return res.status(500).json({ error: error.message });
    }
  }


  if (action === 'delete') {
    // DELETE /api/v2/charts?action=delete&id=123
    if (req.method !== 'DELETE' && req.method !== 'POST') {
      return res.status(405).end();
    }

    if (!id) {
      return res.status(400).json({ error: 'Chart ID is required' });
    }

    let currentUser;
    try {
      currentUser = verifyToken(req);
    } catch { return res.status(401).json({ error: 'Unauthorized' }); }

    try {
      // Get chart to check permissions
      const { rows } = await sql`SELECT uploader_id FROM Charts WHERE id = ${id}`;

      if (rows.length === 0) {
        return res.status(404).json({ error: 'Chart not found' });
      }

      const chart = rows[0];

      // Only uploader, admin, or moderator can delete (reviewer 仅审核，无删除管理权)
      if (currentUser.role !== 'admin' &&
          currentUser.role !== 'moderator' &&
          currentUser.id !== chart.uploader_id) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      // 事务内清理依赖记录并删除谱面：Scores/Comments 等无 CASCADE 的表显式清理，
      // 任一步失败整体回滚，不会留下删了一半的孤儿数据
      await sql.begin(async (tx) => {
        await tx`DELETE FROM ChartVotes WHERE chart_id = ${id}`;
        await tx`DELETE FROM PublishRequests WHERE chart_id = ${id}`;
        await tx`DELETE FROM Scores WHERE chart_id = ${id}`;
        await tx`DELETE FROM ChartLikes WHERE chart_id = ${id}`;
        await tx`DELETE FROM Comments WHERE target_type = 'chart' AND target_id = ${id}`;
        await tx`DELETE FROM Charts WHERE id = ${id}`;
      });

      // Optional: Clean up associated files from R2 (commented out as it may cause issues if files are shared)
      // Note: Only delete if files are not used by other charts
      // Consider implementing a reference counter or scheduled cleanup job instead
      // const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      // const { r2, R2_PUBLIC_DOMAIN } = await import('../_utils/r2.js');
      // try {
      //   const filesToDelete = [chart.cover_url, chart.file_url, chart.audio_url]
      //     .filter(url => url && url.includes(R2_PUBLIC_DOMAIN))
      //     .map(url => url.split(R2_PUBLIC_DOMAIN + '/')[1]);
      //
      //   for (const key of filesToDelete) {
      //     await r2.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
      //   }
      // } catch (r2Error) {
      //   console.error('R2 cleanup error:', r2Error);
      // }

      // Invalidate cache for charts list and detail
      try {
        await invalidateChartCaches(id, { includeHistory: false });
      } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError);
        // Continue even if cache invalidation fails
      }

      // 用户主页内嵌该用户的谱面列表，删除后同步失效
      try {
        const cache = (await import('../_utils/cache.js')).default;
        await cache.invalidatePattern(`users:detail:${chart.uploader_id}:*`);
        await cache.invalidatePattern(`users:get:${chart.uploader_id}:*`);
      } catch { /* best-effort */ }

      return res.status(200).json({ message: 'Chart deleted successfully' });
    } catch (error) {
      console.error('charts:delete error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  // POST /api/v2/charts?action=like - Like/unlike a chart
  if (action === 'like') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    let user;
    try {
      user = verifyToken(req);
    } catch {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { chartId, action: likeAction } = req.body || {};
    if (!chartId || !likeAction) {
      return res.status(400).json({ error: 'chartId and action (like|unlike) are required' });
    }

    if (!['like', 'unlike'].includes(likeAction)) {
      return res.status(400).json({ error: 'action must be "like" or "unlike"' });
    }

    try {
      // Check if chartlikes table exists
      const { rows: tableCheck } = await sql`
        SELECT EXISTS (
          SELECT FROM information_schema.tables 
          WHERE table_schema = 'public' 
          AND table_name = 'chartlikes'
        ) as exists
      `;
      
      if (!tableCheck[0]?.exists) {
        return res.status(503).json({ 
          error: 'Like feature not available. Please run database migration: npm run db:migrate' 
        });
      }

      // Verify chart exists
      const { rows: chartRows } = await sql`SELECT id FROM Charts WHERE id = ${chartId}`;
      if (!chartRows || chartRows.length === 0) {
        return res.status(404).json({ error: 'Chart not found' });
      }

      if (likeAction === 'like') {
        // Insert like (ignore if already exists)
        await sql`
          INSERT INTO chartlikes (chart_id, user_id)
          VALUES (${chartId}, ${user.id})
          ON CONFLICT (chart_id, user_id) DO NOTHING
        `;
      } else {
        // Remove like
        await sql`
          DELETE FROM chartlikes
          WHERE chart_id = ${chartId} AND user_id = ${user.id}
        `;
      }

      // Get updated like count
      const { rows: countRows } = await sql`
        SELECT COUNT(*) as count FROM chartlikes WHERE chart_id = ${chartId}
      `;
      const likeCount = parseInt(countRows[0]?.count || 0, 10);

      // Update Charts table like_count (denormalized for performance)
      await sql`
        UPDATE Charts SET like_count = ${likeCount} WHERE id = ${chartId}
      `;

      // Invalidate cache (versioned detail + legacy detail + lists + local cache)
      try {
        await invalidateChartCaches(chartId);
      } catch (cacheError) {
        console.warn('Cache invalidation error:', cacheError);
      }

      return res.status(200).json({
        message: likeAction === 'like' ? 'Chart liked' : 'Chart unliked',
        is_liked: likeAction === 'like',
        like_count: likeCount
      });
    } catch (error) {
      console.error('charts:like error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    return res.status(404).json({ error: 'Invalid action', actionReceived: action, query: req.query });
  }

  return res.status(404).json({ error: 'Invalid action' });
}
