import { sql } from '../_utils/db.js';
import redis from '../_utils/redis.js';
import cache, { singleflight } from '../_utils/cache.js';
import { verifyToken } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import logger from '../_utils/logger.js';
import localCache from '../_utils/localCache.js';
import { CHARTS_CACHE_VERSION, chartDetailCacheKey, invalidateChartCaches } from '../_utils/chartCache.js';
import { invalidateScoreCaches } from '../_utils/scoreCache.js';

// Handle all charts-related endpoints: /api/v2/charts?action=list|detail|delete&id=...
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';
import { serverError } from '../_utils/respond.js';

const PUBLIC_CACHE_CONTROL = 'public, max-age=15, stale-while-revalidate=60';


// chartlikes 表是否存在：进程内只确认一次。
// 原实现在每次 detail/like 请求都查一遍 information_schema，而每次 sql`` 都要新建
// 一条 neon 连接，等于为「表在不在」这个几乎恒定的事实付了一次完整往返。
// 用 Promise 记忆化，失败按「不存在」处理（调用方已有默认值兜底）。
let __chartLikesTableExists = null;
function chartLikesTableExists() {
  if (__chartLikesTableExists === null) {
    __chartLikesTableExists = sql`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'chartlikes'
      ) AS exists
    `
      .then((r) => !!(r.rows && r.rows[0] && r.rows[0].exists))
      .catch((e) => {
        console.warn('chartlikes existence check failed:', e && e.message ? e.message : e);
        return false;
      });
  }
  return __chartLikesTableExists;
}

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
          // hidden 谱面（软删除）对普通用户及上传者本人一律不可见，仅在管理端检索/查看
          if (statusQuery === 'pending') {
            whereClause += ` AND c.status = 'pending' AND c.uploader_id = $${paramIndex}`;
            params.push(currentUser.id);
            paramIndex++;
          } else if (statusQuery === 'all') {
            // Return all charts uploaded by the user regardless of status
            whereClause += ` AND c.uploader_id = $${paramIndex} AND c.status <> 'hidden'`;
            params.push(currentUser.id);
            paramIndex++;
          } else {
            // default behavior: approved charts plus user's own charts (any status)
            whereClause += ` AND (c.status = 'approved' OR (c.uploader_id = $${paramIndex} AND c.status <> 'hidden'))`;
            params.push(currentUser.id);
            paramIndex++;
          }
        }
      } else {
        // Public users only see approved
        whereClause += " AND c.status = 'approved'";
      }

      // 缓存键必须包含 status：否则 ?status=pending 与默认（approved）会共用同一份缓存，
      // 审核端会拿到错误的列表数据。
      const cacheKey = currentUser
        ? redis.key(`charts:list:${CHARTS_CACHE_VERSION}:${currentUser.id}:${currentUser.role}:${isOldest ? 'oldest' : 'newest'}:uploader:${uploaderId || 'all'}:q:${q || ''}:published:${publishedFilter || ''}:status:${statusQuery || 'default'}:${page}:${limit}`)
        : redis.key(`charts:list:${CHARTS_CACHE_VERSION}:public:${isOldest ? 'oldest' : 'newest'}:uploader:${uploaderId || 'all'}:q:${q || ''}:published:${publishedFilter || ''}:status:${statusQuery || 'default'}:${page}:${limit}`);
      const cacheControlHeader = currentUser ? 'private, no-store' : PUBLIC_CACHE_CONTROL;

      const loadChartsList = async () => {
        const listParams = [...params, limit, offset];
        const limitIdx = paramIndex;
        const offsetIdx = paramIndex + 1;
        const orderBy = isOldest ? 'ASC' : 'DESC';

        const queryString = `
            SELECT c.id, c.title, c.artist, c.charter, c.difficulty, c.level, c.bpm, c.cover_url, c.chart_url, c.audio_url, c.meta_url, c.assets_manifest, c.created_at, c.status, c.uploader_id, c.allow_ai_learning, u.username as uploader_name
            FROM charts c
            JOIN users u ON c.uploader_id = u.id
            ${whereClause}
            ORDER BY c.created_at ${orderBy}
            LIMIT $${limitIdx} OFFSET $${offsetIdx};
        `;

        const dbStart = Date.now();
        const { rows } = await sql.query(queryString, listParams);
        const dbMs = Date.now() - dbStart;
        logger.info(`[timing:phase] charts db_query ${cacheKey} ${dbMs}ms`);

        normalizeChartRows(rows);
        rows.forEach(rewriteUrlsInObject);
        return rows;
      };

      try {
        // Try fast local cache first
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms hit`);
          res.setHeader('Cache-Control', cacheControlHeader);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms miss`);

        const cacheGetStart = Date.now();
        const cached = await cache.get(cacheKey);
        const cacheGetMs = Date.now() - cacheGetStart;
        logger.info(`[timing:phase] charts cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

        const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
        if (cached === null && cacheGetMs > STALE_THRESHOLD_MS) {
          const stale = localCache.get(cacheKey, true);
          if (stale) {
            singleflight(`refresh:${cacheKey}`, async () => {
              try {
                const fresh = await loadChartsList();
                await cache.set(cacheKey, fresh, 300);
                try { localCache.set(cacheKey, fresh, 30); } catch { /* best-effort */ }
              } catch { /* ignore */ }
            });
            res.setHeader('Cache-Control', cacheControlHeader);
            return res.status(200).json({ data: stale });
          }
        }

        if (cached !== null) {
          normalizeChartRows(cached);
          (cached || []).forEach(rewriteUrlsInObject);
          try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
          res.setHeader('Cache-Control', cacheControlHeader);
          return res.status(200).json({ data: cached });
        }

        const rows = await singleflight(cacheKey, async () => {
          const fresh = await loadChartsList();
          // 显式 TTL：默认 DEFAULT_TTL 为 24h，列表缓存过久会在失效逻辑漏掉时长期返回脏数据。
          try { await cache.set(cacheKey, fresh, 300); } catch (e) { console.warn('Cache set failed for', cacheKey, e && e.message ? e.message : e); }
          return fresh;
        });

        try { localCache.set(cacheKey, rows, 30); } catch { /* best-effort: ignore */ }
        res.setHeader('Cache-Control', cacheControlHeader);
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
      const cacheKeyDetail = chartDetailCacheKey(id);
      let chart = null;

      const loadChartDetail = async () => {
        const dbStart = Date.now();
        const hasLikesTable = await chartLikesTableExists();
        const { rows } = hasLikesTable
          ? await sql.query(
              `SELECT c.*, u.username as uploader_name, u.avatar_url as uploader_avatar,
                      (SELECT COUNT(*) FROM chartlikes cl WHERE cl.chart_id = c.id)::int AS live_like_count
               FROM Charts c
               LEFT JOIN Users u ON c.uploader_id = u.id
               WHERE c.id = $1`,
              [id]
            )
          : await sql.query(
              `SELECT c.*, u.username as uploader_name, u.avatar_url as uploader_avatar
               FROM Charts c
               LEFT JOIN Users u ON c.uploader_id = u.id
               WHERE c.id = $1`,
              [id]
            );
        const dbMs = Date.now() - dbStart;
        logger.info(`[timing:phase] charts detail db_query ${cacheKeyDetail} ${dbMs}ms`);
        if (rows.length === 0) return null;
        const row = rows[0];
        if (hasLikesTable) {
          row.like_count = parseInt(row.live_like_count || 0, 10);
          delete row.live_like_count;
        } else {
          row.like_count = parseInt(row.like_count || 0, 10);
        }
        normalizeChartRow(row);
        rewriteUrlsInObject(row);
        return row;
      };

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
          normalizeChartRow(cached);
          rewriteUrlsInObject(cached);
          chart = cached;
          try { localCache.set(cacheKeyDetail, cached, 30); } catch { /* best-effort: ignore */ }
        } else {
          chart = await singleflight(cacheKeyDetail, async () => {
            const loaded = await loadChartDetail();
            if (!loaded) return null;
            try { await cache.set(cacheKeyDetail, loaded, 300); } catch (e) { console.warn('Cache set failed for charts:detail', e && e.message ? e.message : e); }
            return loaded;
          });
          if (chart) {
            try { localCache.set(cacheKeyDetail, chart, 30); } catch { /* best-effort: ignore */ }
          }
        }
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

        // hidden 谱面（软删除）仅管理角色可查看：上传者本人也不可见（对外表现为 404）
        if (chart.status === 'hidden') {
          if (currentUser.role !== 'admin' &&
              currentUser.role !== 'reviewer' &&
              currentUser.role !== 'moderator') {
            return res.status(404).json({ error: 'Chart not found' });
          }
        } else if (currentUser.role !== 'admin' &&
            currentUser.role !== 'reviewer' &&
            currentUser.role !== 'moderator' &&
            currentUser.id !== chart.uploader_id) {
          return res.status(404).json({ error: 'Chart not found' });
        }
      }

      // Only query chartlikes per-user when authenticated (anonymous hits already have cached like_count & is_liked=false -> 0 DB queries!)
      if (currentUser) {
        try {
          if (await chartLikesTableExists()) {
            const { rows: likeRows } = await sql.query(
              `SELECT
                 (SELECT COUNT(*) FROM chartlikes WHERE chart_id = $1)::int AS like_count,
                 EXISTS (SELECT 1 FROM chartlikes WHERE chart_id = $1 AND user_id = $2 LIMIT 1) AS is_liked`,
              [id, currentUser.id]
            );
            chart.like_count = parseInt(likeRows[0]?.like_count || 0, 10);
            chart.is_liked = !!(likeRows[0]?.is_liked);
          } else {
            chart.like_count = parseInt(chart.like_count || 0, 10);
            chart.is_liked = false;
          }
        } catch (e) {
          console.warn('chartlikes lookup failed, using defaults:', e && e.message ? e.message : e);
          chart.like_count = parseInt(chart.like_count || 0, 10);
          chart.is_liked = false;
        }
        res.setHeader('Cache-Control', 'private, no-store');
      } else {
        chart.like_count = parseInt(chart.like_count || 0, 10);
        chart.is_liked = false;
        if (chart.status === 'approved') {
          res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
        }
      }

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
      const cacheKey = redis.key(`charts:history:${id}`);

      // Fast path: return from in-process cache if available
      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms hit`);
          res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
          return res.status(200).json({ data: localHit });
        }
        logger.info(`[timing:phase] charts local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) {
        console.warn('charts: local cache check failed', e && e.message ? e.message : e);
      }

      // Ensure chart exists before attempting to cache
      const { rows: chartRows } = await sql`SELECT id, created_at, uploader_id FROM Charts WHERE id = ${id}`;
      if (!chartRows || chartRows.length === 0) return res.status(404).json({ error: 'Chart not found' });

      const events = await cache.fetchOrSet(cacheKey, async () => {
        // Run all 3 history queries concurrently instead of 3 sequential round trips
        const [{ rows: votes }, { rows: prs }, { rows: auditLogs }] = await Promise.all([
          sql`
            SELECT v.vote, v.created_at, v.voter_id, u.username as voter_name
            FROM ChartVotes v
            JOIN Users u ON u.id = v.voter_id
            WHERE v.chart_id = ${id}
            ORDER BY v.created_at ASC
          `,
          sql`
            SELECT pr.id, pr.requested_by, ru.username as requester_name, pr.requested_at, pr.processed, pr.processed_by, pu.username as processed_by_name, pr.processed_at, pr.approved
            FROM PublishRequests pr
            LEFT JOIN Users ru ON ru.id = pr.requested_by
            LEFT JOIN Users pu ON pu.id = pr.processed_by
            WHERE pr.chart_id = ${id}
            ORDER BY pr.requested_at ASC
          `,
          sql`
            SELECT a.chart_id, a.actor_id, u.username as actor_name, a.action, a.detail, a.created_at
            FROM ChartAuditLog a
            LEFT JOIN Users u ON u.id = a.actor_id
            WHERE a.chart_id = ${id}
            ORDER BY a.created_at ASC
          `,
        ]);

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

        for (const a of auditLogs) {
          let parsedDetail = a.detail;
          if (typeof a.detail === 'string' && a.detail) {
            try { parsedDetail = JSON.parse(a.detail); } catch { /* keep raw string */ }
          }
          evts.push({
            type: 'audit',
            ts: a.created_at,
            actor_id: a.actor_id,
            actor_name: a.actor_name,
            action: a.action,
            detail: parsedDetail,
          });
        }

        // sort by timestamp
        evts.sort((a, b) => new Date(a.ts) - new Date(b.ts));
        return evts;
      }, 300); // cache for 300s (5 minutes)

      try { localCache.set(cacheKey, events, 30); } catch { /* best-effort: ignore */ }
      res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
      return res.status(200).json({ data: events });
    } catch (error) {
      console.error('charts:history error', error);
      return serverError(res, error, { code: 'charts_history_failed', context: 'charts:history' });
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

      // 软删除：不物理删除谱面及任何关联数据（投票/上架申请/成绩/点赞/评论全部保留），
      // 仅将 Charts.status 置为 'hidden'；隐藏谱面仅管理角色可检索/查看，可随时恢复。
      //
      // 原实现用 `sql.begin(async (tx) => ...)`，但 @vercel/postgres 底层是 neon 驱动，
      // 根本没有 begin()：调用会直接抛 "sql.begin is not a function"，这就是删除谱面
      // 必现 500 的根因（驱动里 VercelPool.sql 每次调用还会新建一条 neon 连接，
      // 交互式事务在架构上也无法成立）。
      //
      // 改用单条 CTE 语句：UPDATE ... RETURNING + INSERT ... SELECT 在同一条 SQL 内完成，
      // 语义等价于事务（原子、要么都做要么都不做），且只需一次网络往返。
      const auditDetail = '谱面已软删除（隐藏），保留全部关联数据';
      let updated;
      try {
        ({ rows: updated } = await sql.query(
          `WITH updated AS (
             UPDATE Charts SET status = 'hidden' WHERE id = $1 RETURNING id
           )
           INSERT INTO ChartAuditLog (chart_id, actor_id, action, detail)
           SELECT id, $2, $3, $4 FROM updated
           RETURNING chart_id`,
          [id, currentUser.id, 'delete', auditDetail]
        ));
      } catch (e) {
        // 42P01 = undefined_table：迁移未执行时不要让「删除谱面」整体失败，
        // 降级为不带审计的纯更新（状态变更是主操作，审计是辅助记录）。
        if (!(e && e.code === '42P01')) throw e;
        console.warn('charts:delete ChartAuditLog unavailable, falling back to plain update:', e.message);
        ({ rows: updated } = await sql.query(
          `UPDATE Charts SET status = 'hidden' WHERE id = $1 RETURNING id`,
          [id]
        ));
      }
      if (!updated || updated.length === 0) {
        return res.status(404).json({ error: 'Chart not found' });
      }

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

      // Invalidate cache for charts list, detail and history（含 history，确保审计后不被旧缓存污染）
      try {
        await Promise.allSettled([
          invalidateChartCaches(id),
          invalidateScoreCaches({ chartId: id, includeRecent: true, includeAllUsers: true }),
          cache.invalidatePattern(`users:detail:${chart.uploader_id}:*`),
          cache.invalidatePattern(`users:get:${chart.uploader_id}:*`),
        ]);
        try { localCache.delPrefix(`users:`); } catch { /* best-effort */ }
      } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError);
        // Continue even if cache invalidation fails
      }

      return res.status(200).json({ message: 'Chart hidden (soft delete)', status: 'hidden' });
    } catch (error) {
      console.error('charts:delete error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  // POST /api/v2/charts?action=moderate - Hide/reject/restore a chart (admin/reviewer/moderator)
  // 管理操作复用 Charts.status 字段：hide -> 'hidden'，reject -> 'rejected'，restore -> 'approved'
  if (action === 'moderate') {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    let currentUser;
    try {
      currentUser = verifyToken(req);
    } catch { return res.status(401).json({ error: 'Unauthorized' }); }

    // 仅 admin/reviewer/moderator 可管理谱面（reviewer 有审核权，可执行隐藏/拒绝）
    if (currentUser.role !== 'admin' &&
        currentUser.role !== 'reviewer' &&
        currentUser.role !== 'moderator') {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // 优先用 body 的 chartId；同时兜底 query 的 id（与 delete 分支保持一致），
    // 避免调用方漏传 body.chartId 时直接 400（详见 ChartDetailView.moderateChart 早期实现）。
    const { chartId: bodyChartId, action: moderation } = req.body || {};
    const chartId = bodyChartId || id;
    if (!chartId || !moderation) {
      return res.status(400).json({ error: 'chartId and action (hide|reject|restore|re-review) are required' });
    }

    if (!['hide', 'reject', 'restore', 're-review'].includes(moderation)) {
      return res.status(400).json({ error: 'action must be "hide", "reject", "restore" or "re-review"' });
    }

    try {
      // Ensure chart exists
      const { rows } = await sql`SELECT uploader_id FROM Charts WHERE id = ${chartId}`;
      if (rows.length === 0) {
        return res.status(404).json({ error: 'Chart not found' });
      }
      const chart = rows[0];

      const targetStatus = moderation === 'hide' ? 'hidden'
        : moderation === 'reject' ? 'rejected'
        : moderation === 're-review' ? 'pending'
        : 'approved';

      // 状态变更 + 审计日志原子化：同样改用单条 CTE（原因见 delete，sql.begin 不存在）。
      // re-review：重新进入审核流程，清空该谱面历史投票，避免旧投票影响新一轮审核。
      // 注意：Postgres 保证 WITH 中的数据修改语句一定会被完整执行一次，
      // 即使主查询没有引用它的输出，所以 cleared 不会被跳过。
      const auditDetail = `status -> ${targetStatus}`;
      const cteSql = `
        WITH updated AS (
          UPDATE Charts SET status = $1 WHERE id = $2 RETURNING id
        )${moderation === 're-review' ? `
        , cleared AS (
          DELETE FROM ChartVotes WHERE chart_id = $2
        )` : ''}
        INSERT INTO ChartAuditLog (chart_id, actor_id, action, detail)
        SELECT id, $3, $4, $5 FROM updated
        RETURNING chart_id
      `;
      let updated;
      try {
        ({ rows: updated } = await sql.query(cteSql, [targetStatus, chartId, currentUser.id, moderation, auditDetail]));
      } catch (e) {
        if (!(e && e.code === '42P01')) throw e;
        console.warn('charts:moderate ChartAuditLog unavailable, falling back to plain update:', e.message);
        ({ rows: updated } = await sql.query(
          `UPDATE Charts SET status = $1 WHERE id = $2 RETURNING id`,
          [targetStatus, chartId]
        ));
        if (updated.length && moderation === 're-review') {
          await sql.query(`DELETE FROM ChartVotes WHERE chart_id = $1`, [chartId]);
        }
      }
      if (!updated || updated.length === 0) {
        return res.status(404).json({ error: 'Chart not found' });
      }

      // Invalidate cache for charts list and detail
      try {
        await Promise.allSettled([
          invalidateChartCaches(chartId),
          invalidateScoreCaches({ chartId, includeRecent: true, includeAllUsers: true }),
          cache.invalidatePattern(`users:detail:${chart.uploader_id}:*`),
          cache.invalidatePattern(`users:get:${chart.uploader_id}:*`),
        ]);
        try { localCache.delPrefix(`users:`); } catch { /* best-effort */ }
      } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError);
        // Continue even if cache invalidation fails
      }

      return res.status(200).json({ message: 'Chart updated successfully', status: targetStatus });
    } catch (error) {
      console.error('charts:moderate error:', error);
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
      // 复用进程内已缓存的表存在性结果（见上方 chartLikesTableExists）
      if (!(await chartLikesTableExists())) {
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
