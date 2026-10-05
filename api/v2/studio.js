import logger from '../_utils/logger.js';
import { invalidateChartCaches } from '../_utils/chartCache.js';
/* eslint-env node */
import { sql } from '@vercel/postgres';
import { verifyToken } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import { applyCors } from '../_utils/http.js';

// /api/v2/studio?action=pending|vote|publish-requests|approve-publish|request-publish
export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  let { action } = req.query;
  if (!action) action = '';
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // Authenticate for actions that require reviewer/admin
  if (action === 'pending' || action === 'vote' || action === 'publish-requests' || action === 'approve-publish' || action === 'queue') {
    let user;
    try {
      user = verifyToken(req);
    } catch {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!user || (user.role !== 'admin' && user.role !== 'reviewer' && user.role !== 'moderator')) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // GET pending charts (supports q and sort)
    if (action === 'pending' && req.method === 'GET') {
      try {
        const page = parseInt(req.query.page, 10) || 1;
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
        const offset = (page - 1) * limit;
        const q = req.query.q ? String(req.query.q).trim() : null;
        const sort = req.query.sort === 'oldest' ? 'ASC' : 'DESC';

        // Try short-lived Redis cache to reduce DB load for frequent polling
        try {
          const redis = (await import('../_utils/redis.js')).default;
          const cacheKey = redis.key(`studio:pending:${q || ''}:page:${page}:limit:${limit}:sort:${sort}`);
          const cached = await redis.get(cacheKey);
          if (cached) {
            const parsed = JSON.parse(cached);
            return res.status(200).json(parsed);
          }
        } catch { /* ignore redis errors and proceed to DB */ }

        const likeQ = q ? `%${q}%` : null;

        // Aggregated vote counts using JOIN to avoid per-row subqueries
        let query;
        if (q) {
          if (sort === 'ASC') {
            query = await sql`
              SELECT c.id, c.title, c.artist, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at,
                COALESCE(v.approves, 0)::int AS approves,
                COALESCE(v.rejects, 0)::int AS rejects
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              LEFT JOIN (
                SELECT chart_id,
                  SUM(CASE WHEN vote = 'approve' THEN 1 ELSE 0 END) AS approves,
                  SUM(CASE WHEN vote = 'reject' THEN 1 ELSE 0 END) AS rejects
                FROM ChartVotes
                GROUP BY chart_id
              ) v ON v.chart_id = c.id
              WHERE c.status = 'pending'
                AND (c.title ILIKE ${likeQ} OR c.artist ILIKE ${likeQ} OR u.username ILIKE ${likeQ})
              ORDER BY c.created_at ASC
              LIMIT ${limit} OFFSET ${offset}
            `;
          } else {
            query = await sql`
              SELECT c.id, c.title, c.artist, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at,
                COALESCE(v.approves, 0)::int AS approves,
                COALESCE(v.rejects, 0)::int AS rejects
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              LEFT JOIN (
                SELECT chart_id,
                  SUM(CASE WHEN vote = 'approve' THEN 1 ELSE 0 END) AS approves,
                  SUM(CASE WHEN vote = 'reject' THEN 1 ELSE 0 END) AS rejects
                FROM ChartVotes
                GROUP BY chart_id
              ) v ON v.chart_id = c.id
              WHERE c.status = 'pending'
                AND (c.title ILIKE ${likeQ} OR c.artist ILIKE ${likeQ} OR u.username ILIKE ${likeQ})
              ORDER BY c.created_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
          }
        } else {
          if (sort === 'ASC') {
            query = await sql`
              SELECT c.id, c.title, c.artist, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at,
                COALESCE(v.approves, 0)::int AS approves,
                COALESCE(v.rejects, 0)::int AS rejects
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              LEFT JOIN (
                SELECT chart_id,
                  SUM(CASE WHEN vote = 'approve' THEN 1 ELSE 0 END) AS approves,
                  SUM(CASE WHEN vote = 'reject' THEN 1 ELSE 0 END) AS rejects
                FROM ChartVotes
                GROUP BY chart_id
              ) v ON v.chart_id = c.id
              WHERE c.status = 'pending'
              ORDER BY c.created_at ASC
              LIMIT ${limit} OFFSET ${offset}
            `;
          } else {
            query = await sql`
              SELECT c.id, c.title, c.artist, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at,
                COALESCE(v.approves, 0)::int AS approves,
                COALESCE(v.rejects, 0)::int AS rejects
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              LEFT JOIN (
                SELECT chart_id,
                  SUM(CASE WHEN vote = 'approve' THEN 1 ELSE 0 END) AS approves,
                  SUM(CASE WHEN vote = 'reject' THEN 1 ELSE 0 END) AS rejects
                FROM ChartVotes
                GROUP BY chart_id
              ) v ON v.chart_id = c.id
              WHERE c.status = 'pending'
              ORDER BY c.created_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
          }
        }

        const totalRes = q
          ? await sql`
              SELECT COUNT(*) as count
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              WHERE c.status = 'pending' AND (c.title ILIKE ${likeQ} OR c.artist ILIKE ${likeQ} OR u.username ILIKE ${likeQ})
            `
          : await sql`SELECT COUNT(*) as count FROM Charts WHERE status = 'pending'`;

        const rows = (await query).rows || [];
        const total = parseInt(totalRes.rows[0].count, 10) || 0;

        // Ensure any returned URLs are rewritten to CDN if configured
        try { rows.forEach(rewriteUrlsInObject); } catch { /* noop */ }

        const result = { data: rows, page, limit, total };

        // Cache short-lived (5s) to smooth bursts
        try {
          const redis = (await import('../_utils/redis.js')).default;
          const cacheKey = redis.key(`studio:pending:${q || ''}:page:${page}:limit:${limit}:sort:${sort}`);
          await redis.set(cacheKey, JSON.stringify(result), 'EX', 5);
        } catch { /* ignore */ }

        return res.status(200).json(result);
      } catch (error) {
        logger.error('studio:pending error', error);
        return res.status(500).json({ error: error.message });
      }
    }

    // POST vote
    if (action === 'vote' && req.method === 'POST') {
      const { chartId, vote } = req.body || {};
      if (!chartId || !['approve', 'reject'].includes(vote)) return res.status(400).json({ error: 'chartId and vote (approve|reject) required' });

      try {
        // 仅 pending 谱面可投票：已 approved/rejected 的审核不能再被翻状态
        const { rows: target } = await sql`SELECT status FROM Charts WHERE id = ${chartId}`;
        if (!target.length) return res.status(404).json({ error: 'Chart not found' });
        if (target[0].status !== 'pending') {
          return res.status(409).json({ error: '该谱面审核已结束，不能再投票' });
        }

        // Upsert vote
        await sql`
          INSERT INTO ChartVotes (chart_id, voter_id, vote)
          VALUES (${chartId}, ${user.id}, ${vote})
          ON CONFLICT (chart_id, voter_id) DO UPDATE SET vote = EXCLUDED.vote, created_at = CURRENT_TIMESTAMP
        `;

        // Recompute counts
        const { rows: counts } = await sql`
          SELECT
            (SELECT COUNT(*) FROM ChartVotes v WHERE v.chart_id = ${chartId} AND v.vote = 'approve') AS approves,
            (SELECT COUNT(*) FROM ChartVotes v WHERE v.chart_id = ${chartId} AND v.vote = 'reject') AS rejects
        `;
        const approves = parseInt(counts[0].approves || 0, 10);
        const rejects = parseInt(counts[0].rejects || 0, 10);

        // Apply state machine: if approves >= 2 -> approved; else if rejects >= 1 -> rejected; else pending
        let newStatus = 'pending';
        if (approves >= 2) newStatus = 'approved';
        else if (rejects >= 1) newStatus = 'rejected';

        await sql`UPDATE Charts SET status = ${newStatus} WHERE id = ${chartId}`;

        // Invalidate related cache
        try {
          const cache = (await import('../_utils/cache.js')).default;
          await invalidateChartCaches(chartId);
          // also invalidate studio queue cache so reviewers see updated state quickly
          await cache.invalidatePattern('studio:queue:*');
        } catch (e) { logger.warn('Cache invalidate after vote error', e && e.message ? e.message : e); }

        return res.status(200).json({ message: 'Vote recorded', approves, rejects, status: newStatus });
      } catch (error) {
        logger.error('studio:vote error', error);
        return res.status(500).json({ error: error.message });
      }
    }

    // GET publish requests
    if (action === 'publish-requests' && req.method === 'GET') {
      try {
        // short-lived cache to reduce DB load during bursts
        try {
          const redis = (await import('../_utils/redis.js')).default;
          const cacheKey = redis.key('studio:publish-requests');
          const cached = await redis.get(cacheKey);
          if (cached) {
            const parsed = JSON.parse(cached);
            return res.status(200).json(parsed);
          }
        } catch { /* ignore redis */ }

        const { rows } = await sql`
          SELECT pr.id as request_id, c.id as id, c.title, c.cover_url, c.chart_url, u.username as requester_name, pr.requested_at as requested_at, pr.requested_by as requested_by, pr.processed, pr.approved
          FROM PublishRequests pr
          JOIN Charts c ON pr.chart_id = c.id
          LEFT JOIN Users u ON pr.requested_by = u.id
          WHERE pr.processed = FALSE
          ORDER BY pr.requested_at DESC
        `;

        // Rewrite any R2 URLs to CDN domain if configured
        try { rows.forEach(rewriteUrlsInObject); } catch { /* noop */ }

        const result = { data: rows };

        try {
          const redis = (await import('../_utils/redis.js')).default;
          await redis.set(redis.key('studio:publish-requests'), JSON.stringify(result), 'EX', 5);
        } catch { /* ignore */ }

        return res.status(200).json(result);
      } catch (error) {
        logger.error('studio:publish-requests error', error);
        return res.status(500).json({ error: error.message });
      }
    }

    // GET unified review queue: supports various filters (pending_queue, pending, publish_requests, approved, published, rejected_review, rejected_publish)
    if (action === 'queue' && req.method === 'GET') {
      try {
        const filter = req.query.filter || 'pending_queue';
        const page = parseInt(req.query.page, 10) || 1;
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
        const offset = (page - 1) * limit;
        const q = req.query.q ? String(req.query.q).trim() : null;

        const cache = (await import('../_utils/cache.js')).default;
        const cacheKey = `studio:queue:${filter}:page:${page}:limit:${limit}:q:${q || ''}`;

        const result = await cache.fetchOrSet(cacheKey, async () => {
          let rows = [];

          if (filter === 'pending_queue' || filter === 'all_pending') {
            // Combine pending charts and unprocessed publish requests
            const qres = await sql`
              (SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at as ts,
                'review' as type, COALESCE(v.approves, 0)::int AS approves, COALESCE(v.rejects, 0)::int AS rejects,
                NULL::int as request_id, NULL::int as requested_by, NULL::timestamp as requested_at
               FROM Charts c
               LEFT JOIN Users u ON c.uploader_id = u.id
               LEFT JOIN (
                 SELECT chart_id,
                   SUM(CASE WHEN vote = 'approve' THEN 1 ELSE 0 END) AS approves,
                   SUM(CASE WHEN vote = 'reject' THEN 1 ELSE 0 END) AS rejects
                 FROM ChartVotes
                 GROUP BY chart_id
               ) v ON v.chart_id = c.id
               WHERE c.status = 'pending')
               UNION ALL
              (SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u2.username as uploader_name, pr.requested_at as ts,
                'publish_request' as type, NULL::int AS approves, NULL::int AS rejects,
                pr.id as request_id, pr.requested_by as requested_by, pr.requested_at as requested_at
               FROM PublishRequests pr
               JOIN Charts c ON pr.chart_id = c.id
               LEFT JOIN Users u2 ON pr.requested_by = u2.id
               WHERE pr.processed = FALSE)
              ORDER BY ts DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          } else if (filter === 'pending') {
            const qres = await sql`
              SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at as ts,
                'review' as type, COALESCE(v.approves, 0)::int AS approves, COALESCE(v.rejects, 0)::int AS rejects
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              LEFT JOIN (
                SELECT chart_id,
                  SUM(CASE WHEN vote = 'approve' THEN 1 ELSE 0 END) AS approves,
                  SUM(CASE WHEN vote = 'reject' THEN 1 ELSE 0 END) AS rejects
                FROM ChartVotes
                GROUP BY chart_id
              ) v ON v.chart_id = c.id
              WHERE c.status = 'pending'
              ORDER BY c.created_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          } else if (filter === 'publish_requests') {
            const qres = await sql`
              SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, pr.requested_at as ts,
                'publish_request' as type, pr.id as request_id, pr.requested_by as requested_by, pr.requested_at as requested_at
              FROM PublishRequests pr
              JOIN Charts c ON pr.chart_id = c.id
              LEFT JOIN Users u ON pr.requested_by = u.id
              WHERE pr.processed = FALSE
              ORDER BY pr.requested_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          } else if (filter === 'approved') {
            const qres = await sql`
              SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at as ts,
                'approved' as type
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              WHERE c.status = 'approved'
              ORDER BY c.created_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          } else if (filter === 'published') {
            const qres = await sql`
              SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at as ts,
                'published' as type
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              WHERE c.published = TRUE
              ORDER BY c.created_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          } else if (filter === 'rejected_review') {
            const qres = await sql`
              SELECT c.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, c.created_at as ts,
                'rejected_review' as type
              FROM Charts c
              LEFT JOIN Users u ON c.uploader_id = u.id
              WHERE c.status = 'rejected'
              ORDER BY c.created_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          } else if (filter === 'rejected_publish') {
            const qres = await sql`
              SELECT pr.id as id, c.title, c.cover_url, c.chart_url, c.uploader_id, u.username as uploader_name, pr.requested_at as ts,
                'rejected_publish' as type, pr.id as request_id, pr.requested_by as requested_by, pr.requested_at as requested_at
              FROM PublishRequests pr
              JOIN Charts c ON pr.chart_id = c.id
              LEFT JOIN Users u ON pr.requested_by = u.id
              WHERE pr.processed = TRUE AND pr.approved = FALSE
              ORDER BY pr.requested_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            rows = qres.rows || [];
          }

          // Rewrite any CDN urls in rows
          try { rows.forEach(rewriteUrlsInObject); } catch { /* noop */ }

          return { data: rows, page, limit };
        }, 5);

        // Ensure runtime rewrite has been applied to final result as well
        try { result.data.forEach(rewriteUrlsInObject); } catch { /* noop */ }

        return res.status(200).json(result);
      } catch (error) {
        logger.error('studio:queue error', error);
        return res.status(500).json({ error: error.message });
      }
    }

    // POST approve publish
    if (action === 'approve-publish' && req.method === 'POST') {
      const { requestId, approve } = req.body || {};
      if (!requestId || typeof approve === 'undefined') return res.status(400).json({ error: 'requestId and approve(boolean) required' });
      try {
        // 原子消费：处理与标记在同一语句完成，并发第二个请求拿到 0 行 → 404
        const { rows } = await sql`
          UPDATE PublishRequests
          SET processed = TRUE, processed_by = ${user.id}, processed_at = CURRENT_TIMESTAMP, approved = ${approve}
          WHERE id = ${requestId} AND processed = FALSE
          RETURNING chart_id
        `;
        if (!rows || rows.length === 0) return res.status(404).json({ error: 'Request not found or already processed' });
        const reqRow = { chart_id: rows[0].chart_id };

        // Invalidate studio queue so lists update promptly regardless of approve/reject
        try {
          const cache = (await import('../_utils/cache.js')).default;
          await cache.invalidatePattern('studio:queue:*');
        } catch (e) { logger.warn('Cache invalidate for studio queue failed', e && e.message ? e.message : e); }

        if (approve) {
          await sql`UPDATE Charts SET published = TRUE WHERE id = ${reqRow.chart_id}`;

          try {
            const cache = (await import('../_utils/cache.js')).default;
            await invalidateChartCaches(reqRow.chart_id);
            await cache.invalidatePattern('studio:queue:*');
          } catch (e) { logger.warn('Cache invalidate after publish error', e && e.message ? e.message : e); }
        }
        return res.status(200).json({ message: 'Processed' });
      } catch (error) {
        logger.error('studio:approve-publish error', error);
        return res.status(500).json({ error: error.message });
      }
    }

    return res.status(405).end();
  }

  // POST request publish (uploader)
  if (action === 'request-publish' && req.method === 'POST') {
    let user;
    try {
      user = verifyToken(req);
    } catch {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { chartId } = req.body || {};
    if (!chartId) return res.status(400).json({ error: 'chartId required' });

    try {
      // only uploader can request publish and only if status=approved
      const { rows } = await sql`SELECT uploader_id, status FROM Charts WHERE id = ${chartId}`;
      if (!rows || rows.length === 0) return res.status(404).json({ error: 'Chart not found' });
      const chart = rows[0];
      if (chart.uploader_id !== user.id) return res.status(403).json({ error: 'Only uploader can request publish' });
      if (chart.status !== 'approved') return res.status(400).json({ error: 'Chart must be approved before requesting publish' });

      await sql`INSERT INTO PublishRequests (chart_id, requested_by) VALUES (${chartId}, ${user.id})`;
      // invalidate caches so reviewers see the new request promptly
      try {
        const cache = (await import('../_utils/cache.js')).default;
        const redis = (await import('../_utils/redis.js')).default;
        await cache.del(redis.key(`charts:history:${chartId}`));
        await cache.invalidatePattern('studio:queue:*');
      } catch (e) { logger.warn('Cache invalidate after request-publish error', e && e.message ? e.message : e); }
      return res.status(200).json({ message: 'Publish requested' });
    } catch (error) {
      logger.error('studio:request-publish error', error);
      return res.status(500).json({ error: error.message });
    }
  }

  return res.status(404).json({ error: 'Invalid action' });
}
