import { sql } from '../_utils/db.js';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { r2, R2_BUCKET_NAME, R2_PUBLIC_DOMAIN, putObject, rewritePublicUrl, getPresignedPutUrl } from '../_utils/r2.js';
import { verifyToken } from '../_utils/auth.js';
import { parseMrpMeta, writeMrpPackage } from '../_utils/mrp.js';
import redis from '../_utils/redis.js';
import cache, { singleflight } from '../_utils/cache.js';
import localCache from '../_utils/localCache.js';
import logger from '../_utils/logger.js';
import { attachTiming } from '../_utils/timing.js';
import formidable from 'formidable';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { applyCors } from '../_utils/http.js';

/* eslint-env node */
export const config = {
  api: {
    bodyParser: false,
  },
};

const PRIVILEGED_ROLES = ['admin', 'reviewer', 'moderator'];

// —— 分资源上传（.mrp init/finalize）公共常量与 helper ——
// Vercel 平台请求体上限 4.5MB；阈值取 3.5MB 与谱面包一致。
const RP_BIG_FILE_THRESHOLD = 3.5 * 1024 * 1024;
const MAX_PACKAGE_RESOURCES = 200;
const RP_PACKAGE_ID_RE = /^rp-\d+-[a-f0-9]{12}$/;

// DataArea 块 key 白名单校验：禁绝对路径 / .. 穿越 / 空路径（与 zip 规则一致）。
const sanitizeResourcePath = (name) => {
  if (!name || typeof name !== 'string') return null;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((p) => p === '..')) return null;
  const clean = parts.filter((p) => p !== '.' && p !== '').join('/');
  if (!clean) return null;
  return clean;
};

// multipart 文件字段名 = `inline_` + base64url(UTF-8 path)，与 upload.js 一致。
const inlineFieldName = (safePath) => 'inline_' + Buffer.from(safePath, 'utf8').toString('base64url');
const inlineFieldPath = (fieldName) => {
  if (!fieldName || typeof fieldName !== 'string' || !fieldName.startsWith('inline_')) return null;
  try { return Buffer.from(fieldName.slice('inline_'.length), 'base64url').toString('utf8'); } catch { return null; }
};

// Cache TTLs (seconds). Uploads/reviews invalidate the namespace explicitly;
// download counts may lag by at most one TTL.
const LIST_CACHE_TTL = 60;
const DETAIL_CACHE_TTL = 60;
const CACHE_NAMESPACE = 'resource_packs:*';
const PUBLIC_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=120';
const PACK_COLUMNS = 'id, name, description, version, author, license, other_information, create_time, update_time, file_url, status, download_count, created_at';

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
  attachTiming(req, res, 'resource_packs');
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

      // The visible set depends on the caller, so the viewer belongs in the key.
      const viewerKey = currentUser ? `${currentUser.id}:${currentUser.role}` : 'anon';
      const cacheKey = redis.key(`resource_packs:list:${viewerKey}:${statusQuery}:${q}:${sort}:${page}:${limit}:up:${uploaderId || ''}`);
      const cacheControlHeader = currentUser ? 'private, no-store' : PUBLIC_CACHE_CONTROL;

      // Total is counted with the same filters (without pagination) so the
      // client can build paginated views. Run count + list concurrently.
      const loadList = async () => {
        const [countRes, rowsRes] = await Promise.all([
          sql.query(`SELECT COUNT(*) AS count FROM ResourcePacks ${whereClause}`, params),
          sql.query(
            `SELECT ${PACK_COLUMNS} FROM ResourcePacks ${whereClause} ${orderClause} LIMIT $${p} OFFSET $${p + 1}`,
            [...params, limit, offset]
          ),
        ]);
        const total = parseInt(countRes.rows[0] && countRes.rows[0].count, 10) || 0;
        return { items: rowsRes.rows.map(rowToItem), total };
      };

      const localHit = localCache.get(cacheKey);
      if (localHit) {
        logger.info(`[timing:phase] resource_packs local_cache_get ${cacheKey} hit`);
        res.setHeader('Cache-Control', cacheControlHeader);
        return res.status(200).json({ data: localHit });
      }

      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;

      if (cached === null && cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          singleflight(`refresh:${cacheKey}`, async () => {
            try {
              const fresh = await loadList();
              await cache.set(cacheKey, fresh, LIST_CACHE_TTL);
              try { localCache.set(cacheKey, fresh, Math.min(LIST_CACHE_TTL, 30)); } catch { /* best-effort */ }
            } catch { /* ignore */ }
          });
          res.setHeader('Cache-Control', cacheControlHeader);
          return res.status(200).json({ data: stale });
        }
      }

      let result = cached;
      if (result) {
        // Backward compatibility if an older cached shape `{ rows, total }` exists in Redis
        if (!result.items && Array.isArray(result.rows)) {
          result = { items: result.rows.map(rowToItem), total: result.total };
        }
        try { localCache.set(cacheKey, result, Math.min(LIST_CACHE_TTL, 30)); } catch { /* best-effort */ }
      } else {
        result = await singleflight(cacheKey, async () => {
          const fresh = await loadList();
          await cache.set(cacheKey, fresh, LIST_CACHE_TTL);
          return fresh;
        });
        try { localCache.set(cacheKey, result, Math.min(LIST_CACHE_TTL, 30)); } catch { /* best-effort */ }
      }

      res.setHeader('Cache-Control', cacheControlHeader);
      return res.status(200).json({
        data: {
          items: result.items,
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
      const cacheKey = redis.key(`resource_packs:detail:${id}`);

      // Only approved packs are cached: visibility of the others depends on the caller.
      const localHit = localCache.get(cacheKey);
      if (localHit && localHit.status === 'approved') {
        res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
        return res.status(200).json({ data: rowToItem(localHit) });
      }

      const cached = await cache.get(cacheKey);
      if (cached && cached.status === 'approved') {
        try { localCache.set(cacheKey, cached, Math.min(DETAIL_CACHE_TTL, 30)); } catch { /* best-effort */ }
        res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
        return res.status(200).json({ data: rowToItem(cached) });
      }

      const { rows } = await sql`SELECT id, name, description, version, author, license, other_information, create_time, update_time, file_url, uploader_id, status, download_count, created_at FROM ResourcePacks WHERE id = ${id}`;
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
        res.setHeader('Cache-Control', 'private, no-store');
      } else {
        await cache.set(cacheKey, pack, DETAIL_CACHE_TTL);
        try { localCache.set(cacheKey, pack, Math.min(DETAIL_CACHE_TTL, 30)); } catch { /* best-effort */ }
        res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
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
      const detailKey = redis.key(`resource_packs:detail:${id}`);
      await cache.del(detailKey);
      try { localCache.del(detailKey); } catch { /* best-effort */ }

      return res.redirect(rewritePublicUrl(pack.file_url));
    } catch (error) {
      console.error('resource_packs:download error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'POST' && action === 'init') {
    let userId;
    try {
      userId = verifyToken(req).id;
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + e.message });
    }

    const body = req.body || {};
    const resources = Array.isArray(body.resources) ? body.resources : null;
    if (!resources || resources.length === 0) {
      return res.status(400).json({ error: 'resources required' });
    }
    if (resources.length > MAX_PACKAGE_RESOURCES) {
      return res.status(400).json({ error: `Too many resources (max ${MAX_PACKAGE_RESOURCES})` });
    }

    try {
      const packageId = `rp-${Date.now()}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      // staging 前缀与最终归档 key（resource-packs/{now}-{userId}-{name}.mrp）隔离。
      const prefix = `resource-packs/staging/${packageId}`;
      const out = [];
      // inline 总量预算：finalize 的 multipart 请求体必须整体 < Vercel 4.5MB，
      // 故所有 inline 块总字节数限制为 RP_BIG_FILE_THRESHOLD；单块超阈值或剩余
      // 预算不足时强制转 presigned PUT 直传（key 不变）。
      let inlineBudget = RP_BIG_FILE_THRESHOLD;
      for (const r of resources) {
        const safeName = sanitizeResourcePath(r && r.path);
        if (!safeName) return res.status(400).json({ error: `Invalid resource path: ${r && r.path}` });
        const size = Number(r.size);
        if (!Number.isFinite(size) || size < 0) return res.status(400).json({ error: `Invalid resource size for ${safeName}` });
        const contentType = typeof r.contentType === 'string' && r.contentType ? r.contentType : 'application/octet-stream';
        const key = `${prefix}/${safeName}`;
        const inline = size < RP_BIG_FILE_THRESHOLD && size <= inlineBudget;
        if (inline) inlineBudget -= size;
        const item = { path: safeName, key, size, contentType, inline };
        if (!inline) {
          item.presignedUrl = await getPresignedPutUrl(key, contentType);
        }
        out.push(item);
      }

      const meta = body.meta && typeof body.meta === 'object' ? body.meta : {};
      return res.status(200).json({
        packageId,
        prefix,
        resources: out,
        metaFields: {
          name: String(meta.name || ''),
          description: String(meta.description || ''),
          version: String(meta.version || ''),
          author: String(meta.author || ''),
          license: String(meta.license || ''),
          otherInformation: String(meta.otherInformation || ''),
        },
        expiresAt: Date.now() + 600000,
      });
    } catch (error) {
      console.error('resource_packs:init error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'POST' && action === 'finalize') {
    let userId;
    try {
      userId = verifyToken(req).id;
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + e.message });
    }

    const form = formidable({ multiples: true });
    let fields;
    let files;
    try {
      [fields, files] = await form.parse(req);
    } catch (e) {
      return res.status(400).json({ error: 'Failed to parse upload: ' + (e && e.message ? e.message : e) });
    }

    const packageId = String(fields.packageId?.[0] || '');
    if (!RP_PACKAGE_ID_RE.test(packageId)) {
      return res.status(400).json({ error: 'Invalid packageId' });
    }
    const prefix = `resource-packs/staging/${packageId}`;

    let resources = [];
    try {
      resources = JSON.parse(fields.resources?.[0] || '[]');
    } catch {
      return res.status(400).json({ error: 'Invalid resources payload' });
    }
    if (!Array.isArray(resources) || resources.length === 0 || resources.length > MAX_PACKAGE_RESOURCES) {
      return res.status(400).json({ error: 'Invalid resources list' });
    }

    // Declared outside so the catch can clean up staging + the final object on failure.
    let finalKey = null;
    const stagingKeys = [];

    try {
      // 组装 DataArea 块：直传资源从 staging 拉回，inline 从 multipart 文件字段取。
      const blocks = [];
      for (const r of resources) {
        const safeName = sanitizeResourcePath(r && r.path);
        if (!safeName) return res.status(400).json({ error: `Invalid resource path: ${r && r.path}` });
        const expectedKey = `${prefix}/${safeName}`;
        if (String(r.key) !== expectedKey) {
          return res.status(400).json({ error: `Key mismatch for ${safeName}` });
        }
        const size = Number(r.size);
        if (!Number.isFinite(size) || size < 0) return res.status(400).json({ error: `Invalid size for ${safeName}` });

        if (r.inline === true) {
          const fieldName = inlineFieldName(safeName);
          const file = files[fieldName]?.[0];
          if (!file) return res.status(400).json({ error: `Inline resource missing: ${safeName}` });
          const data = fs.readFileSync(file.filepath);
          if (data.length !== size) {
            return res.status(400).json({ error: `Inline resource size mismatch for ${safeName}` });
          }
          blocks.push({ key: safeName, data });
        } else {
          let body;
          try {
            const obj = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: expectedKey }));
            body = Buffer.from(await obj.Body.transformToByteArray());
          } catch (e) {
            return res.status(400).json({ error: `Direct resource not found in storage: ${safeName}` });
          }
          if (body.length !== size) {
            return res.status(400).json({ error: `Direct resource size mismatch for ${safeName}` });
          }
          stagingKeys.push(expectedKey);
          blocks.push({ key: safeName, data: body });
        }
      }

      const name = String(fields.name?.[0] || '');
      if (!name) return res.status(400).json({ error: 'Resource pack name is required' });

      // 重组 MRP0：MetaData 采用前端提交字段（最终权威校验 = 服务端重新 parse）。
      const now = Date.now();
      const buffer = writeMrpPackage({
        meta: {
          formatVersion: 1,
          name,
          description: String(fields.description?.[0] || ''),
          version: String(fields.version?.[0] || ''),
          author: String(fields.author?.[0] || ''),
          license: String(fields.license?.[0] || ''),
          otherInformation: String(fields.other_information?.[0] || ''),
          createTime: now,
          updateTime: now,
        },
        blocks,
      });

      let parsedMeta;
      try {
        parsedMeta = parseMrpMeta(buffer);
      } catch (e) {
        return res.status(500).json({ error: 'Failed to rebuild resource pack: ' + (e && e.message ? e.message : String(e)) });
      }
      if (!parsedMeta.name) return res.status(400).json({ error: 'Resource pack name is required' });

      const createTime = parsedMeta.createTime > 0 ? parsedMeta.createTime : null;
      const updateTime = parsedMeta.updateTime > 0 ? parsedMeta.updateTime : null;

      // 归档文件名白名单：meta.name 安全化，禁路径片段。
      const safeBase = String(parsedMeta.name).replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'pack';
      finalKey = `resource-packs/${now}-${userId}-${safeBase}.mrp`;

      await putObject({
        Bucket: R2_BUCKET_NAME,
        Key: finalKey,
        Body: buffer,
        ContentType: 'application/octet-stream',
      });

      const { rows } = await sql`
        INSERT INTO ResourcePacks (
          name, description, version, author, license, other_information,
          create_time, update_time, file_url, uploader_id, status, download_count
        )
        VALUES (
          ${parsedMeta.name}, ${toText(parsedMeta.description)}, ${toText(parsedMeta.version)}, ${toText(parsedMeta.author)}, ${toText(parsedMeta.license)}, ${toText(parsedMeta.otherInformation)},
          ${createTime}, ${updateTime}, ${`${R2_PUBLIC_DOMAIN}/${finalKey}`}, ${userId}, 'pending', 0
        )
        RETURNING id
      `;

      // 成功后清理 staging 直传对象（best-effort，避免孤儿对象残留）。
      for (const sk of stagingKeys) {
        try {
          await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET_NAME, Key: sk }));
        } catch (e) {
          console.warn('resource_packs:finalize failed to clean staging object', { key: sk, error: e && e.message ? e.message : e });
        }
      }

      // New packs change every listing (including the pending queue).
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
      // Drop the final object if it was created but the transaction failed.
      if (finalKey) {
        try {
          await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET_NAME, Key: finalKey }));
        } catch (e) {
          console.warn('resource_packs: failed to delete orphan final object', { key: finalKey, error: e && e.message ? e.message : e });
        }
      }
      console.error('resource_packs:finalize error:', error);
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
