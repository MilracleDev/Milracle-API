import { sql } from '@vercel/postgres';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { r2, R2_BUCKET_NAME, R2_PUBLIC_DOMAIN, putObject, rewritePublicUrl } from '../_utils/r2.js';
import { verifyToken } from '../_utils/auth.js';
import { parseMrpMeta } from '../_utils/mrp.js';
import redis from '../_utils/redis.js';
import formidable from 'formidable';
import fs from 'fs';
import path from 'path';
import { applyCors } from '../_utils/http.js';

/* eslint-env node */
export const config = {
  api: {
    bodyParser: false,
  },
};

const PRIVILEGED_ROLES = ['admin', 'reviewer', 'moderator'];

// Cache TTLs (seconds). Uploads/reviews invalidate the namespace explicitly;
// download counts may lag by at most one TTL.
const LIST_CACHE_TTL = 60;
const DETAIL_CACHE_TTL = 60;
const CACHE_NAMESPACE = 'resource_packs:*';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// Client-facing sort values -> SQL ordering. Default: popular.
const SORT_ORDERS = {
  'time-newest': 'created_at DESC',
  'time-oldest': 'created_at ASC',
  popular: 'download_count DESC',
};

const toText = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

// MiluneResourcePack::MetaData shape (camelCase, mirroring the .mrp binary layout).
// `status` / `download_count` / `created_at` are extra fields for the web
// moderation UI — game clients only read id / meta / file_url.
function rowToItem(row) {
  return {
    id: row.id,
    meta: {
      name: row.name,
      description: row.description,
      version: row.version,
      author: row.author,
      license: row.license,
      otherInformation: row.other_information,
      createTime: row.create_time,
      updateTime: row.update_time,
    },
    file_url: rewritePublicUrl(row.file_url),
    status: row.status,
    download_count: row.download_count,
    created_at: row.created_at,
  };
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  let { action } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // bodyParser is disabled for multipart upload, so parse JSON bodies manually for actions that need them.
  if (!req.body && req.headers['content-type']?.includes('application/json')) {
    let body = '';
    await new Promise((resolve) => {
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        try { req.body = body ? JSON.parse(body) : {}; } catch { req.body = {}; }
        resolve();
      });
    });
  }

  if (req.method === 'GET' && action === 'list') {
    try {
      let currentUser = null;
      try {
        if (req.headers.authorization) currentUser = verifyToken(req);
      } catch { /* optional auth */ }

      const isPrivileged = currentUser && PRIVILEGED_ROLES.includes(currentUser.role);
      const statusQuery = String(req.query.status || '').toLowerCase();
      const q = String(req.query.q || '').trim();
      const sort = String(req.query.sort || 'popular').toLowerCase();

      const conditions = [];
      const params = [];
      let p = 1;

      // Optional uploader filter：个人主页「上传的资源包」列表用。
      // 状态规则沿用下方逻辑——公开视角只会看到 approved（本人的 pending 见下方分支）。
      const uploaderId = req.query.uploader_id ? parseInt(req.query.uploader_id, 10) : null;
      if (uploaderId && !isNaN(uploaderId)) {
        conditions.push(`uploader_id = $${p++}`);
        params.push(uploaderId);
      }

      // Status filter: privileged reviewers can request pending, approved, rejected, or all.
      // Non-privileged callers requesting pending will only see their own pending items.
      if (isPrivileged) {
        if (statusQuery === 'all') {
          // no status filter
        } else if (['pending', 'approved', 'rejected'].includes(statusQuery)) {
          conditions.push(`status = $${p++}`);
          params.push(statusQuery);
        } else {
          conditions.push(`status = $${p++}`);
          params.push('approved');
        }
      } else {
        if (statusQuery === 'pending') {
          if (currentUser) {
            conditions.push(`status = 'pending' AND uploader_id = $${p++}`);
            params.push(currentUser.id);
          } else {
            conditions.push('1=0');
          }
        } else if (statusQuery === 'all') {
          if (currentUser) {
            conditions.push(`(status = 'approved' OR uploader_id = $${p++})`);
            params.push(currentUser.id);
          } else {
            conditions.push(`status = 'approved'`);
          }
        } else {
          conditions.push(`status = 'approved'`);
        }
      }

      if (q) {
        conditions.push(`(name ILIKE $${p} OR author ILIKE $${p} OR description ILIKE $${p})`);
        params.push(`%${q}%`);
        p++;
      }

      const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      // hasOwn guard: without it, sort=constructor would resolve to Object's
      // prototype member and end up in the ORDER BY clause.
      const sortOrder = Object.hasOwn(SORT_ORDERS, sort) ? SORT_ORDERS[sort] : SORT_ORDERS.popular;
      const orderClause = `ORDER BY ${sortOrder}`;

      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const requestedLimit = parseInt(req.query.limit, 10);
      const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : DEFAULT_LIMIT, 1), MAX_LIMIT);
      const offset = (page - 1) * limit;

      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      // The visible set depends on the caller, so the viewer belongs in the key.
      const viewerKey = currentUser ? `${currentUser.id}:${currentUser.role}` : 'anon';
      const cacheKey = redis.key(`resource_packs:list:${viewerKey}:${statusQuery}:${q}:${sort}:${page}:${limit}:up:${uploaderId || ''}`);

      // Total is counted with the same filters (without pagination) so the
      // client can build paginated views.
      const loadList = async () => {
        const { rows: countRows } = await sql.query(
          `SELECT COUNT(*) AS count FROM ResourcePacks ${whereClause}`,
          params
        );
        const total = parseInt(countRows[0] && countRows[0].count, 10) || 0;

        const { rows } = await sql.query(
          `SELECT * FROM ResourcePacks ${whereClause} ${orderClause} LIMIT $${p} OFFSET $${p + 1}`,
          [...params, limit, offset]
        );
        return { rows, total };
      };

      let result = localCache.get(cacheKey) || (await cache.get(cacheKey));
      if (!result) {
        result = await loadList();
        await cache.set(cacheKey, result, LIST_CACHE_TTL);
        localCache.set(cacheKey, result, Math.min(LIST_CACHE_TTL, 30));
      }

      return res.status(200).json({
        data: {
          items: result.rows.map(rowToItem),
          total: result.total,
        },
      });
    } catch (error) {
      console.error('resource_packs:list error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'GET' && action === 'detail') {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'Resource pack ID is required' });

    try {
      const cache = (await import('../_utils/cache.js')).default;
      const cacheKey = redis.key(`resource_packs:detail:${id}`);

      // Only approved packs are cached: visibility of the others depends on the caller.
      const cached = await cache.get(cacheKey);
      if (cached && cached.status === 'approved') {
        return res.status(200).json({ data: rowToItem(cached) });
      }

      const { rows } = await sql`SELECT * FROM ResourcePacks WHERE id = ${id}`;
      if (rows.length === 0) return res.status(404).json({ error: 'Resource pack not found' });

      const pack = rows[0];

      // Non-approved packs are only visible to their uploader or to reviewers/admins.
      if (pack.status !== 'approved') {
        let currentUser = null;
        try {
          if (req.headers.authorization) currentUser = verifyToken(req);
        } catch { /* optional auth */ }

        const isPrivileged = currentUser && PRIVILEGED_ROLES.includes(currentUser.role);
        if (!currentUser || (!isPrivileged && currentUser.id !== pack.uploader_id)) {
          return res.status(404).json({ error: 'Resource pack not found' });
        }
      } else {
        await cache.set(cacheKey, pack, DETAIL_CACHE_TTL);
      }

      return res.status(200).json({ data: rowToItem(pack) });
    } catch (error) {
      console.error('resource_packs:detail error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'GET' && action === 'download') {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'Resource pack ID is required' });

    try {
      const { rows } = await sql`SELECT status, file_url, uploader_id FROM ResourcePacks WHERE id = ${id}`;
      if (rows.length === 0) return res.status(404).json({ error: 'Resource pack not found' });

      const pack = rows[0];

      if (pack.status !== 'approved') {
        let currentUser = null;
        try {
          if (req.headers.authorization) currentUser = verifyToken(req);
        } catch { /* optional auth */ }

        const isPrivileged = currentUser && PRIVILEGED_ROLES.includes(currentUser.role);
        if (!currentUser || (!isPrivileged && currentUser.id !== pack.uploader_id)) {
          return res.status(403).json({ error: 'Forbidden' });
        }
      }

      await sql`UPDATE ResourcePacks SET download_count = download_count + 1 WHERE id = ${id}`;

      // Drop the cached detail so the new download count is reflected.
      const cache = (await import('../_utils/cache.js')).default;
      await cache.del(redis.key(`resource_packs:detail:${id}`));

      return res.redirect(rewritePublicUrl(pack.file_url));
    } catch (error) {
      console.error('resource_packs:download error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'POST' && action === 'upload') {
    let userId;
    try {
      userId = verifyToken(req).id;
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + e.message });
    }

    const form = formidable({});
    // Declared outside the try so the catch can clean up an orphaned object.
    let key = null;

    try {
      const [, files] = await form.parse(req);
      const file = files.file?.[0];
      if (!file) return res.status(400).json({ error: 'No file uploaded' });

      const buffer = fs.readFileSync(file.filepath);

      // Resource packs use the custom .mrp format (MRP0 magic); parse MetaData
      // before any R2/DB mutation. All information comes from the server-side
      // parse — form fields are ignored.
      let meta;
      try {
        meta = parseMrpMeta(buffer);
      } catch (e) {
        return res.status(400).json({ error: 'Invalid resource pack: ' + (e && e.message ? e.message : String(e)) });
      }

      const name = meta.name || null;
      if (!name) return res.status(400).json({ error: 'Resource pack name is required' });

      // 0 means "unset" in MRP timestamps; store NULL instead.
      const createTime = meta.createTime > 0 ? meta.createTime : null;
      const updateTime = meta.updateTime > 0 ? meta.updateTime : null;

      const now = Date.now();
      // basename keeps a crafted filename from steering the object key.
      key = `resource-packs/${now}-${userId}-${path.basename(file.originalFilename || 'pack.mrp')}`;

      await putObject({
        Bucket: R2_BUCKET_NAME,
        Key: key,
        Body: buffer,
        ContentType: file.mimetype || 'application/octet-stream',
      });

      const { rows } = await sql`
        INSERT INTO ResourcePacks (
          name, description, version, author, license, other_information,
          create_time, update_time, file_url, uploader_id, status, download_count
        )
        VALUES (
          ${name}, ${toText(meta.description)}, ${toText(meta.version)}, ${toText(meta.author)}, ${toText(meta.license)}, ${toText(meta.otherInformation)},
          ${createTime}, ${updateTime}, ${`${R2_PUBLIC_DOMAIN}/${key}`}, ${userId}, 'pending', 0
        )
        RETURNING id
      `;

      // New packs change every listing (including the pending queue). This must
      // never fail an otherwise successful upload.
      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern(CACHE_NAMESPACE);
        try { localCache.delPrefix('resource_packs:'); } catch { /* best-effort: ignore */ }
      } catch (e) {
        console.warn('resource_packs: cache invalidation failed', e && e.message ? e.message : e);
      }

      return res.status(200).json({ data: { id: rows[0].id } });
    } catch (error) {
      // The file may already be in R2: drop the orphan so a failed upload
      // never leaves an unreferenced object behind.
      if (key) {
        try {
          await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
        } catch (e) {
          console.warn('resource_packs: failed to delete orphan object', { key, error: e && e.message ? e.message : e });
        }
      }
      console.error('resource_packs:upload error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'POST' && action === 'review') {
    let user;
    try {
      user = verifyToken(req);
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + e.message });
    }

    if (!PRIVILEGED_ROLES.includes(user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { id, status } = req.body || {};
    if (!id || !status) return res.status(400).json({ error: 'id and status are required' });
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'status must be "approved" or "rejected"' });

    try {
      // 回避自查：不允许审核自己上传的资源包
      const { rows: packRows } = await sql`SELECT uploader_id FROM ResourcePacks WHERE id = ${id}`;
      if (packRows.length && packRows[0].uploader_id === user.id) {
        return res.status(403).json({ error: '不能审核自己上传的资源包' });
      }

      const { rows } = await sql`UPDATE ResourcePacks SET status = ${status} WHERE id = ${id} RETURNING id`;
      if (rows.length === 0) return res.status(404).json({ error: 'Resource pack not found' });

      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern(CACHE_NAMESPACE);
        await cache.del(redis.key(`resource_packs:detail:${id}`));
        try { localCache.delPrefix('resource_packs:'); } catch { /* best-effort: ignore */ }
      } catch (e) {
        console.warn('resource_packs: cache invalidation failed', e && e.message ? e.message : e);
      }

      return res.status(200).json({ data: { id: rows[0].id } });
    } catch (error) {
      console.error('resource_packs:review error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    return res.status(404).json({ error: 'Invalid action', actionReceived: action, query: req.query });
  }

  return res.status(404).json({ error: 'Invalid action' });
}
