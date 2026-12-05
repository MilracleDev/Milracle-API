import logger from '../_utils/logger.js';
import { invalidateChartCaches } from '../_utils/chartCache.js';
import { invalidateScoreCaches } from '../_utils/scoreCache.js';
import { sql } from '@vercel/postgres';
import redis from '../_utils/redis.js';
import { verifyToken } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import { applyCors } from '../_utils/http.js';
import { serverError } from '../_utils/respond.js';
import { runBackup } from '../_utils/backup.js';

// Handle all admin-related endpoints: /api/v2/admin?action=stats|users|charts
export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  // Cron 数据库备份入口（原 GitHub Actions backup.yml，改用 Vercel Cron）：
  // Vercel Cron 请求会携带 `Authorization: Bearer $CRON_SECRET`（CRON_SECRET 已配置时）。
  // 未配置密钥时不执行（fail-closed），请求落入下方 admin 鉴权并返回 401。
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization === `Bearer ${cronSecret}`) {
    try {
      const result = await runBackup();
      logger.log('[admin/cron] db backup done:', JSON.stringify(result));
      return res.status(200).json({ message: 'Backup completed', ...result });
    } catch (e) {
      logger.error('[admin/cron] db backup failed:', e);
      return res.status(500).json({ error: 'Backup failed' });
    }
  }

  let { action } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // Auth check for all admin routes
  // Admin-only: stats, users list/update, charts management are restricted to the admin role.
  // Reviewer/moderator only handle review flows (studio.js / resource-packs.js), not these admin endpoints.
  let currentUser = null;
  try {
    currentUser = verifyToken(req);
  } catch {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (currentUser.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }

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

  if (action === 'stats') {
    // GET /api/v2/admin?action=stats
    try {
      const [users, charts, creations, downloads] = await Promise.all([
        sql`SELECT COUNT(*) as count FROM Users`,
        sql`SELECT COUNT(*) as count FROM Charts`,
        sql`SELECT COUNT(*) as count FROM Creations`,
        sql`SELECT COUNT(*) as count FROM Downloads`
      ]);

      const parseCount = (r) => {
        try {
          const c = r?.rows?.[0]?.count;
          return Number((c === undefined || c === null) ? 0 : c);
        } catch { return 0 }
      }

      return res.status(200).json({ data: {
        users: parseCount(users),
        charts: parseCount(charts),
        creations: parseCount(creations),
        downloads: parseCount(downloads)
      } });
    } catch (error) {
      console.error('admin:stats error:', error, { query: req.query, body: req.body });
      const isProd = (typeof globalThis !== 'undefined' && globalThis.process && globalThis.process.env && globalThis.process.env.NODE_ENV === 'production');
      return res.status(500).json({ error: !isProd ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (action === 'users') {
    // GET /api/v2/admin?action=users (list users)
    // PUT /api/v2/admin?action=users (update user)
    if (req.method === 'GET') {
      try {
        // Pagination / sorting / filtering for admin user list
        const page = parseInt(req.query.page, 10) || 1;
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
        const offset = (page - 1) * limit;
        const sort = req.query.sort === 'username' ? 'username' : (req.query.sort === 'role' ? 'role' : 'created_at');
        const order = (req.query.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
        const roleFilter = req.query.role || null;
        const statusFilter = req.query.status || null;
        const q = req.query.q ? String(req.query.q).trim() : null;

        let whereClause = 'WHERE 1=1';
        const params = [];
        let idx = 1;
        if (roleFilter) { whereClause += ` AND role = $${idx}`; params.push(roleFilter); idx++; }
        if (statusFilter) { whereClause += ` AND status = $${idx}`; params.push(statusFilter); idx++; }
        if (q) { whereClause += ` AND (username ILIKE $${idx} OR email ILIKE $${idx})`; params.push('%' + q + '%'); idx++; }

        // total
        const totalRes = await sql.query(`SELECT COUNT(*) as count FROM Users ${whereClause}`, params);
        const total = parseInt(totalRes.rows[0].count, 10) || 0;

        // Try selecting role and status; if status doesn't exist, fall back handled by inner try
        let selectSql = `SELECT id, username, email, avatar_url, role, status, bio, milkloud_id, created_at FROM Users ${whereClause} ORDER BY ${sort} ${order} LIMIT $${idx} OFFSET $${idx + 1}`;
        params.push(limit); params.push(offset);
        let rows;
        try {
          const r = await sql.query(selectSql, params);
          rows = r.rows;
        } catch (innerError) {
          console.warn('admin:users GET primary select failed; falling back to narrower select:', innerError && innerError.message ? innerError.message : innerError);
          // adjust select without status
          selectSql = `SELECT id, username, email, avatar_url, role, bio, milkloud_id, created_at FROM Users ${whereClause} ORDER BY ${sort} ${order} LIMIT $${idx} OFFSET $${idx + 1}`;
          const r2 = await sql.query(selectSql, params);
          rows = r2.rows.map(row => ({ ...row, status: row.status || 'active' }));
        }

        // Rewrite avatar urls to CDN domain if configured
        rows.forEach(rewriteUrlsInObject);

        return res.status(200).json({ data: rows, page, limit, total });
      } catch (error) {
        console.error('admin:users GET error:', error, { query: req.query });
        const isProd = (typeof globalThis !== 'undefined' && globalThis.process && globalThis.process.env && globalThis.process.env.NODE_ENV === 'production');
        return res.status(500).json({ error: !isProd ? (error.message || String(error)) : 'Internal Server Error' });
      }
    }

    if (req.method === 'PUT') {
      const { userId, role, status } = req.body;

      // Only admin can update user roles/status
      if (currentUser.role !== 'admin') {
        return res.status(403).json({ error: 'Forbidden' });
      }

      if (!userId) {
        return res.status(400).json({ error: 'User ID is required' });
      }

      // Validate role and status values
      const ALLOWED_ROLES = ['user', 'admin', 'reviewer', 'moderator'];
      const ALLOWED_STATUSES = ['active', 'suspended', 'banned', 'pending'];

      if (role && !ALLOWED_ROLES.includes(role)) {
        return res.status(400).json({ error: 'Invalid role' });
      }
      if (status && !ALLOWED_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
      }

      try {
        logger.log('admin:users PUT payload:', { userId, role, status, currentUser: currentUser && { id: currentUser.id, role: currentUser.role } });
        if (role && status) {
          await sql`UPDATE Users SET role = ${role}, status = ${status} WHERE id = ${userId}`;
        } else if (role) {
          await sql`UPDATE Users SET role = ${role} WHERE id = ${userId}`;
        } else if (status) {
          await sql`UPDATE Users SET status = ${status} WHERE id = ${userId}`;
        } else {
          return res.status(400).json({ error: 'No updates provided' });
        }

        // Invalidate team list cache so frontend sees fresh role data
        try {
          await redis.del(redis.key('team:list'));
          const cache = (await import('../_utils/cache.js')).default;
          await cache.invalidatePattern('users:list:*');
          await cache.invalidatePattern(`users:detail:${userId}:*`);
          await cache.invalidatePattern(`users:get:${userId}:*`);
        } catch (e) {
          console.warn('Redis del failed for team:list after user update', e && e.message ? e.message : e);
        }

        // Return updated user so UI can react (e.g., update current user's localStorage)
        try {
          const { rows: updatedRows } = await sql`SELECT id, username, email, avatar_url, role, status, bio, milkloud_id, created_at FROM Users WHERE id = ${userId}`;
          const updatedUser = updatedRows && updatedRows[0] ? updatedRows[0] : null;
          return res.status(200).json({ message: 'User updated successfully', user: updatedUser });
        } catch {
          return res.status(200).json({ message: 'User updated successfully' });
        }
      } catch (error) {
        console.error('admin:users PUT error:', error, { body: req.body });
        return serverError(res, error, { code: 'admin_user_update_failed', context: 'admin:users PUT' });
      }
    }

    return res.status(405).end();
  }

  if (action === 'charts') {
    // GET /api/v2/admin?action=charts (list charts)
    // PUT /api/v2/admin?action=charts (update chart)
    if (req.method === 'GET') {
      try {
        // Allow admin UI to request charts filtered by status, e.g. ?status=pending
        const statusQuery = (req.query.status || '').toLowerCase();

        if (statusQuery === 'pending' || statusQuery === 'approved' || statusQuery === 'rejected') {
          const { rows } = await sql`
            SELECT c.*, u.username as uploader_name
            FROM Charts c
            LEFT JOIN Users u ON c.uploader_id = u.id
            WHERE c.status = ${statusQuery}
            ORDER BY c.created_at DESC
          `;
          rows.forEach(rewriteUrlsInObject);
          return res.status(200).json({ data: rows });
        }

        // default: return all charts
        const { rows } = await sql`
          SELECT c.*, u.username as uploader_name
          FROM Charts c
          LEFT JOIN Users u ON c.uploader_id = u.id
          ORDER BY c.created_at DESC
        `;
        rows.forEach(rewriteUrlsInObject);
        return res.status(200).json({ data: rows });
      } catch (error) {
        console.error('admin:charts GET error:', error, { query: req.query });
        return serverError(res, error, { code: 'admin_charts_list_failed', context: 'admin:charts GET' });
      }
    }

    if (req.method === 'PUT') {
      // Accept either { chartId, status } or { id, status } from frontend
      const chartId = req.body.chartId || req.body.id;
      const { status } = req.body;

      if (!chartId || !status) {
        return res.status(400).json({ error: 'Chart ID and status are required' });
      }

      const ALLOWED_STATUSES = ['pending', 'approved', 'rejected'];
      if (!ALLOWED_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Invalid status value' });
      }

      try {
        logger.log('admin:charts PUT payload:', req.body);
        await sql`UPDATE Charts SET status = ${status} WHERE id = ${chartId}`;
        try {
          await Promise.allSettled([
            invalidateChartCaches(chartId, { includeHistory: false }),
            invalidateScoreCaches({ chartId, includeRecent: true, includeAllUsers: true }),
          ]);
        } catch (e) { console.warn('Cache invalidate after admin update', e && e.message ? e.message : e); }
        return res.status(200).json({ message: 'Chart updated successfully' });
      } catch (error) {
        console.error('admin:charts PUT error:', error, { body: req.body });
        return serverError(res, error, { code: 'admin_chart_update_failed', context: 'admin:charts PUT' });
      }
    }

    return res.status(405).end();
  }



  return res.status(404).json({ error: 'Invalid action' });
}
