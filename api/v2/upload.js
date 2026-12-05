import { sql } from '@vercel/postgres';
import redis from '../_utils/redis.js';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { r2, R2_BUCKET_NAME, R2_PUBLIC_DOMAIN, FILE_CDN_DOMAIN, putObject, rewritePublicUrl, getPresignedPutUrl } from '../_utils/r2.js';
import { verifyToken } from '../_utils/auth.js';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../_utils/config.js';
import formidable from 'formidable';
import fs from 'fs';
import crypto from 'crypto';
import AdmZip from 'adm-zip';
import path from 'path';
import { invalidateChartCaches } from '../_utils/chartCache.js';
import cache from '../_utils/cache.js';
import localCache from '../_utils/localCache.js';
import { makePackageId, processChartPackage, sanitizeZipPath, contentTypeFor, resolveChartUploadValues } from '../_utils/chartPack.js';
import { applyCors } from '../_utils/http.js';

/* eslint-env node */
export const config = {
  api: {
    bodyParser: false,
  },
};

// —— 分资源上传（chart-zip init/finalize）公共常量与 helper ——
// Vercel 平台请求体上限 4.5MB；预留头部/元数据余量，阈值取 3.5MB。
const CHART_BIG_FILE_THRESHOLD = 3.5 * 1024 * 1024;
const MAX_PACKAGE_RESOURCES = 200;
// makePackageId() = `${Date.now()}-${hex12}`（chartPack.js）
const PACKAGE_ID_RE = /^\d+-[a-f0-9]{12}$/;

// bodyParser 已关闭，JSON 请求手动读取（与 resource_packs.js 一致）。
const readJsonBody = (req) => new Promise((resolve) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk.toString(); });
  req.on('end', () => {
    try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); }
  });
});

// multipart 文件字段名 = `inline_` + base64url(UTF-8 path)。字符集 [A-Za-z0-9_-]，
// 可安全作为字段名；服务端还原后与资源清单比对防篡改。
const inlineFieldName = (safePath) => 'inline_' + Buffer.from(safePath, 'utf8').toString('base64url');
const inlineFieldPath = (fieldName) => {
  if (!fieldName || typeof fieldName !== 'string' || !fieldName.startsWith('inline_')) return null;
  try { return Buffer.from(fieldName.slice('inline_'.length), 'base64url').toString('utf8'); } catch { return null; }
};


export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).end();

  let { type, action } = req.query;
  if (typeof type === 'string' && type.includes('?')) type = type.split('?')[0];
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];


  if (req.method === 'GET' && action === 'avatar') {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId required' });

    try {
      const { rows } = await sql`SELECT avatar_url FROM Users WHERE id = ${userId}`;
      const avatarUrl = rows[0]?.avatar_url;





      const isDefaultAvatar = !avatarUrl || avatarUrl === '/avatar.png' || avatarUrl === `${R2_PUBLIC_DOMAIN}/avatar.png` || (avatarUrl && avatarUrl.endsWith('/avatar.png'));

      if (isDefaultAvatar) {




        try {
          const cacheKey = redis.key('avatar:default');
          const cached = await redis.get(cacheKey);

          if (cached) {
            try {
              const payload = JSON.parse(cached);
              res.setHeader('Content-Type', payload.contentType || 'image/png');
              res.setHeader('Cache-Control', 'public, max-age=31536000');
              return res.end(Buffer.from(payload.data, 'base64'));
            } catch (e) {

              console.warn('Invalid cached default avatar, falling back to disk', e && e.message ? e.message : e);
            }
          }


          const avatarPath = path.resolve(process.cwd(), 'public', 'avatar.png');
          const buffer = fs.readFileSync(avatarPath);
          const payload = JSON.stringify({ contentType: 'image/png', data: buffer.toString('base64') });
          try {

            await redis.set(cacheKey, payload, 'EX', 7 * 24 * 3600);
          } catch (e) {
            console.warn('Failed to cache default avatar in Redis', e && e.message ? e.message : e);
          }

          res.setHeader('Content-Type', 'image/png');
          res.setHeader('Cache-Control', 'public, max-age=31536000');
          return res.end(buffer);
        } catch (error) {
          console.error('Error serving default avatar:', error);
          return res.status(500).json({ error: 'Failed to serve avatar' });
        }
      }




      if (avatarUrl.startsWith('http')) {
        // Redirect through configured CDN if present
        return res.redirect(rewritePublicUrl(avatarUrl));
      }


      // Normalize key: accept full URLs from legacy host, CDN, or plain keys
      let key = avatarUrl;
      const candidates = [R2_PUBLIC_DOMAIN, 'https://file.starsriverorg.cn', 'http://file.starsriverorg.cn', FILE_CDN_DOMAIN].filter(Boolean);
      for (const host of candidates) {
        if (typeof key === 'string' && key.startsWith(host + '/')) {
          key = key.slice(host.length + 1);
          break;
        }
      }
      if (typeof key === 'string' && key.startsWith('/')) key = key.slice(1);

      const command = new GetObjectCommand({
        Bucket: R2_BUCKET_NAME,
        Key: key,
      });

      const response = await r2.send(command);
      const stream = response.Body;


      res.setHeader('Content-Type', response.ContentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=31536000');


      stream.pipe(res);
    } catch (error) {
      console.error('Error serving avatar:', error);
      return res.status(500).json({ error: 'Failed to serve avatar' });
    }
    return;
  }

  const isMobileUA = (ua) => /Mobile|Android|iPhone|iPad|iPod/i.test(ua || '')

  const handleUploadError = (res, req, error) => {
    const ua = req.headers['user-agent'] || ''
    if (String(error.message || '').includes('Forbidden') && isMobileUA(ua)) {

      return res.status(502).json({ error: `Upload blocked by R2: ${error.message}. If this only happens on mobile, try switching network, using a different browser, or upload from desktop.` })
    }
    return res.status(500).json({ error: error.message })
  }

  if (type === 'avatar') {

    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: 'No token provided' });

    const token = authHeader.split(' ')[1];
    let userId;

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      userId = decoded.id;
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const form = formidable({});

    try {
      const [, files] = await form.parse(req);
      const file = files.file?.[0];

      if (!file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }


      const MAX_FILE_SIZE = 8 * 1024 * 1024;
      if (file.size > MAX_FILE_SIZE) {
        return res.status(400).json({ error: 'File too large. Maximum size is 8MB' });
      }


      const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
      if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
        return res.status(400).json({ error: 'Invalid file type. Only images allowed.' });
      }

      const buffer = fs.readFileSync(file.filepath);
      // basename 化：客户端提供的 originalFilename 可能包含路径片段
      const filename = `avatar-${userId}-${Date.now()}-${path.basename(file.originalFilename || 'avatar.png')}`;
      const contentType = file.mimetype || 'application/octet-stream';
        console.log(`Got avatar upload from ${req.headers['user-agent'] || 'unknown UA'}, size ${buffer.length} bytes`)


      try {
        const { rows } = await sql`SELECT avatar_url FROM Users WHERE id = ${userId}`;
        if (rows.length > 0 && rows[0].avatar_url) {
          const oldUrl = rows[0].avatar_url;
          const candidates = [R2_PUBLIC_DOMAIN, 'https://file.starsriverorg.cn', 'http://file.starsriverorg.cn', FILE_CDN_DOMAIN].filter(Boolean);
          for (const host of candidates) {
            if (oldUrl.includes(host)) {
              const oldKey = oldUrl.split(`${host}/`)[1];
              if (oldKey) {
                try {
                  await r2.send(new DeleteObjectCommand({
                    Bucket: R2_BUCKET_NAME,
                    Key: oldKey,
                  }));
                } catch (e) {
                  console.warn('Failed to delete old avatar', e && e.message ? e.message : e);
                }
              }
              break;
            }
          }
        }
      } catch (err) {
        console.error('Error deleting old avatar:', err);
      }


        try {
          console.log('Uploading avatar to R2', { key: filename, size: buffer.length, ua: req.headers['user-agent'] })
      await putObject({
        Bucket: R2_BUCKET_NAME,
        Key: filename,
        Body: buffer,
        ContentType: contentType,
          });
        } catch (err) {
          console.error('Avatar upload failed', { err: err.message, ua: req.headers['user-agent'], filename });
          throw err
        }

      const url = `${R2_PUBLIC_DOMAIN}/${filename}`;

      return res.status(200).json({ url: rewritePublicUrl(url) });
    } catch (error) {
      console.error(error);
      return handleUploadError(res, req, error);
    }
  }

  if (type === 'evidence') {
    // 工单 / 举报的佐证材料：需登录，仅图片或 PDF，≤ 5MB
    let evidenceUser;
    try {
      evidenceUser = verifyToken(req);
    } catch {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const EVIDENCE_MIME_EXT = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'application/pdf': 'pdf',
    };
    const MAX_EVIDENCE_SIZE = 5 * 1024 * 1024;

    const form = formidable({});
    try {
      const [, files] = await form.parse(req);
      const file = files.file?.[0];
      if (!file) return res.status(400).json({ error: 'No file uploaded' });
      if (file.size > MAX_EVIDENCE_SIZE) {
        return res.status(400).json({ error: 'File too large. Maximum size is 5MB' });
      }

      const ext = EVIDENCE_MIME_EXT[file.mimetype];
      if (!ext) {
        return res.status(400).json({ error: 'Invalid file type. Only images and PDF are allowed.' });
      }

      const buffer = fs.readFileSync(file.filepath);
      const key = `ticket-evidence/${evidenceUser.id}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
      await putObject({
        Bucket: R2_BUCKET_NAME,
        Key: key,
        Body: buffer,
        ContentType: file.mimetype,
      });

      return res.status(200).json({ url: rewritePublicUrl(`${R2_PUBLIC_DOMAIN}/${key}`), key });
    } catch (error) {
      console.error(error);
      return handleUploadError(res, req, error);
    }
  }

  if (type === 'file') {

    let isAdmin = false;
    // ADMIN_SECRET 未配置时直接不可用（fail-closed）；比较用常量时间，
    // 防止时序侧信道，也杜绝 secret 缺失时 'Bearer undefined' 意外通过
    const adminSecret = process.env.ADMIN_SECRET;
    const authHeader = req.headers.authorization || '';
    if (adminSecret && authHeader === `Bearer ${adminSecret}`) {
      isAdmin = crypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(`Bearer ${adminSecret}`));
    } else {
      try {
        const user = verifyToken(req);
        if (user && (user.role === 'admin' || user.role === 'moderator')) isAdmin = true;
      } catch { /* ignore */ }
    }

    if (!isAdmin) return res.status(401).json({ error: 'Unauthorized' });

    try {
      const filename = req.query.filename || 'file';

      let buffer = Buffer.alloc(0);
      let contentType = req.headers['content-type'] || 'application/octet-stream';

      // If the request is multipart/form-data, parse it with formidable so we can get the actual file mimetype
      if (/multipart\/form-data/i.test(contentType)) {
        try {
          const form = formidable({ multiples: true });
          const [, files] = await form.parse(req);
          const f = files.file?.[0] || files.file;
          if (f && f.filepath) {
            buffer = fs.readFileSync(f.filepath);
            contentType = f.mimetype || contentType;
          }
        } catch (e) {
          console.warn('Formidable parse failed for multipart upload', e && e.message ? e.message : e);
        }
      } else {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(chunk);
        }
        buffer = Buffer.concat(chunks);
      }

      if (!buffer || buffer.length === 0) {
        return res.status(400).json({ error: 'Empty upload body' });
      }


        try {
          console.log('Uploading file to R2', { key: filename, size: buffer.length, ua: req.headers['user-agent'] })
          const putParams = {
            Bucket: R2_BUCKET_NAME,
            Key: filename,
            Body: buffer,
            ContentType: contentType,
          };
          if (/^image\//i.test(contentType)) {
            const base = path.basename(filename);
            // Use an ASCII-safe filename when possible, otherwise use RFC5987 "filename*" encoding
            if (/^[\x20-\x7E]+$/.test(base) && !/["\\]/.test(base)) {
              putParams.ContentDisposition = `inline; filename="${base}"`;
            } else {
              const encoded = encodeURIComponent(base);
              putParams.ContentDisposition = `inline; filename*=UTF-8''${encoded}`;
            }
          }
          await putObject(putParams);
        } catch (err) {
          console.error('File upload failed', { err: err.message, ua: req.headers['user-agent'], filename });
          throw err
        }

      const url = `${R2_PUBLIC_DOMAIN}/${filename}`;

      return res.status(200).json({ url: rewritePublicUrl(url) });
    } catch (error) {
      console.error('File upload error', error);
      return handleUploadError(res, req, error);
    }
  }

  if (type === 'chart-zip') {

    // —— 分资源上传：init（校验资源清单，大文件签发 presigned PUT URL，小文件标 inline） ——
    if (action === 'init') {
      try {
        verifyToken(req);
      } catch (error) {
        return res.status(401).json({ error: 'Unauthorized: ' + error.message });
      }

      let body = {};
      if (req.headers['content-type']?.includes('application/json')) {
        body = await readJsonBody(req);
      }
      const resources = Array.isArray(body.resources) ? body.resources : null;
      if (!resources || resources.length === 0) {
        return res.status(400).json({ error: 'resources required' });
      }
      if (resources.length > MAX_PACKAGE_RESOURCES) {
        return res.status(400).json({ error: `Too many resources (max ${MAX_PACKAGE_RESOURCES})` });
      }

      try {
        const packageId = makePackageId();
        const prefix = `charts/${packageId}`;
        const out = [];
        // inline 总量预算：finalize 的 multipart 请求体必须整体 < Vercel 4.5MB，
        // 故所有 inline 文件总字节数限制为 CHART_BIG_FILE_THRESHOLD；单文件超阈值
        // 或剩余预算不足时强制转 presigned PUT 直传（key 不变）。
        let inlineBudget = CHART_BIG_FILE_THRESHOLD;
        for (const r of resources) {
          const safePath = sanitizeZipPath(r && r.path);
          if (!safePath) return res.status(400).json({ error: `Invalid resource path: ${r && r.path}` });
          const size = Number(r.size);
          if (!Number.isFinite(size) || size < 0) return res.status(400).json({ error: `Invalid resource size for ${safePath}` });
          const contentType = typeof r.contentType === 'string' && r.contentType ? r.contentType : contentTypeFor(safePath);
          const key = `${prefix}/${safePath}`;
          const inline = size < CHART_BIG_FILE_THRESHOLD && size <= inlineBudget;
          if (inline) inlineBudget -= size;
          const item = { path: safePath, key, size, contentType, inline };
          if (!inline) {
            item.presignedUrl = await getPresignedPutUrl(key, contentType);
          }
          out.push(item);
        }
        return res.status(200).json({
          packageId,
          prefix,
          resources: out,
          expiresAt: Date.now() + 600000,
        });
      } catch (error) {
        console.error(error);
        return handleUploadError(res, req, error);
      }
    }

    // —— 分资源上传：finalize（拉回直传资源 + 收 inline 文件，复用 chartPack 解析入库） ——
    if (action === 'finalize') {
      let uploaderId;
      try {
        uploaderId = verifyToken(req).id;
      } catch (error) {
        return res.status(401).json({ error: 'Unauthorized: ' + error.message });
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
      if (!PACKAGE_ID_RE.test(packageId)) {
        return res.status(400).json({ error: 'Invalid packageId' });
      }
      const prefix = `charts/${packageId}`;

      let resources = [];
      try {
        resources = JSON.parse(fields.resources?.[0] || '[]');
      } catch {
        return res.status(400).json({ error: 'Invalid resources payload' });
      }
      if (!Array.isArray(resources) || resources.length === 0 || resources.length > MAX_PACKAGE_RESOURCES) {
        return res.status(400).json({ error: 'Invalid resources list' });
      }

      try {
        // 组装 entries：直传资源从 R2 拉回（确认存在 + 取内容），inline 从 multipart 文件字段取。
        const entries = [];
        const directPaths = new Set();
        for (const r of resources) {
          const safePath = sanitizeZipPath(r && r.path);
          if (!safePath) return res.status(400).json({ error: `Invalid resource path: ${r && r.path}` });
          const expectedKey = `${prefix}/${safePath}`;
          if (String(r.key) !== expectedKey) {
            return res.status(400).json({ error: `Key mismatch for ${safePath}` });
          }
          const size = Number(r.size);
          if (!Number.isFinite(size) || size < 0) return res.status(400).json({ error: `Invalid size for ${safePath}` });

          if (r.inline === true) {
            const fieldName = inlineFieldName(safePath);
            const file = files[fieldName]?.[0];
            if (!file) return res.status(400).json({ error: `Inline resource missing: ${safePath}` });
            const data = fs.readFileSync(file.filepath);
            if (data.length !== size) {
              return res.status(400).json({ error: `Inline resource size mismatch for ${safePath}` });
            }
            entries.push({ path: safePath, data });
          } else {
            let body;
            try {
              const obj = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: expectedKey }));
              body = Buffer.from(await obj.Body.transformToByteArray());
            } catch (e) {
              return res.status(400).json({ error: `Direct resource not found in storage: ${safePath}` });
            }
            if (body.length !== size) {
              return res.status(400).json({ error: `Direct resource size mismatch for ${safePath}` });
            }
            directPaths.add(safePath);
            entries.push({ path: safePath, data: body });
          }
        }

        // 直传资源已在 R2（key 即最终 key），跳过重复上传；inline 资源在此上传。
        const upload = async (key, body, contentType) => {
          const rel = key.slice(prefix.length + 1);
          if (directPaths.has(rel)) {
            return rewritePublicUrl(`${R2_PUBLIC_DOMAIN}/${key}`);
          }
          await putObject({ Bucket: R2_BUCKET_NAME, Key: key, Body: body, ContentType: contentType });
          return rewritePublicUrl(`${R2_PUBLIC_DOMAIN}/${key}`);
        };

        const pkg = await processChartPackage({ entries, packageId, upload });
        if (!pkg.chartUrl) {
          return res.status(400).json({ error: 'Chart file not found in package' });
        }
        for (const w of pkg.warnings) {
          console.warn(`[chart-zip:finalize] ${w}`);
        }

        const v = fields.allow_ai_learning?.[0];
        const allowAiLearning = v === true || v === 'true' || v === '1';
        const chartValues = resolveChartUploadValues(fields, pkg.meta);

        const { rows } = await sql`
          INSERT INTO Charts (
            title, artist, charter, difficulty, level, bpm, offset_val,
            cover_url, chart_url, audio_url, uploader_id, status, description, allow_ai_learning,
            meta_url, extra_url, assets_manifest
          )
          VALUES (
            ${chartValues.title},
            ${chartValues.artist},
            ${chartValues.charter},
            ${chartValues.difficulty},
            ${chartValues.level},
            ${chartValues.bpm},
            ${chartValues.offset},
            ${pkg.coverUrl},
            ${pkg.chartUrl},
            ${pkg.audioUrl},
            ${uploaderId},
            'pending',
            ${chartValues.description},
            ${allowAiLearning},
            ${pkg.metaUrl},
            ${pkg.extraUrl},
            ${JSON.stringify(pkg.manifest)}
          )
          RETURNING id
        `;

        try {
          await Promise.allSettled([
            invalidateChartCaches(rows[0].id),
            cache.invalidatePattern(`users:detail:${uploaderId}:*`),
          ]);
          try { localCache.delPrefix('users:'); } catch { /* best-effort */ }
        } catch (cacheError) {
          console.error('Cache invalidation error after chart finalize:', cacheError);
        }

        const responsePayload = { message: 'Upload successful', id: rows[0].id, packageId };
        if (pkg.metaMissing) {
          responsePayload.warning = 'meta.json not found in package; chart/audio/cover resolved by type. A backfill may be needed.';
        }
        return res.status(200).json(responsePayload);
      } catch (error) {
        console.error(error);
        return handleUploadError(res, req, error);
      }
    }

    let uploaderId;
    try {
      const user = verifyToken(req);
      uploaderId = user.id;
    } catch (error) {
      return res.status(401).json({ error: 'Unauthorized: ' + error.message });
    }

    const form = formidable({});

    try {
      const [fields, files] = await form.parse(req);
      const file = files.file?.[0];

      if (!file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }


      const zip = new AdmZip(file.filepath);
      const zipEntries = zip.getEntries();

      // Fresh package prefix: every object for this upload lives under
      // charts/{packageId}/... and is referenced by assets_manifest.
      const packageId = makePackageId();

      // 解压体积双重上限：formidable 只限制压缩体积，zip bomb 可放大数十倍。
      // 按条目声明大小预检 + 实际解压累计双保险。
      const MAX_TOTAL_UNCOMPRESSED = 200 * 1024 * 1024;
      const MAX_ENTRY_UNCOMPRESSED = 64 * 1024 * 1024;
      let totalUncompressed = 0;
      const entries = [];
      for (const e of zipEntries) {
        if (e.isDirectory || e.entryName.endsWith('/')) continue;
        if (Number(e.header.size) > MAX_ENTRY_UNCOMPRESSED) {
          return res.status(413).json({ error: '压缩包内单个文件过大（解压后上限 64MB）' });
        }
        const data = e.getData();
        totalUncompressed += data.length;
        if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) {
          return res.status(413).json({ error: '压缩包解压后总大小超出上限（200MB）' });
        }
        entries.push({ path: e.entryName, data });
      }

      // R2 upload callback shared by the pack processor.
      const upload = async (key, body, contentType) => {
        await putObject({
          Bucket: R2_BUCKET_NAME,
          Key: key,
          Body: body,
          ContentType: contentType,
        });
        return rewritePublicUrl(`${R2_PUBLIC_DOMAIN}/${key}`);
      };

      console.log(`Processing chart-zip upload, packageId=${packageId}, entries=${entries.length}, ua: ${req.headers['user-agent'] || 'unknown UA'}`);

      const pkg = await processChartPackage({ entries, packageId, upload });

      if (!pkg.chartUrl) {
        return res.status(400).json({ error: 'Chart file not found in zip' });
      }

      for (const w of pkg.warnings) {
        console.warn(`[chart-zip] ${w}`);
      }

      const v = fields.allow_ai_learning?.[0];
      const allowAiLearning = v === true || v === 'true' || v === '1';
      const chartValues = resolveChartUploadValues(fields, pkg.meta);

      const { rows } = await sql`
        INSERT INTO Charts (
          title, artist, charter, difficulty, level, bpm, offset_val,
          cover_url, chart_url, audio_url, uploader_id, status, description, allow_ai_learning,
          meta_url, extra_url, assets_manifest
        )
        VALUES (
          ${chartValues.title},
          ${chartValues.artist},
          ${chartValues.charter},
          ${chartValues.difficulty},
          ${chartValues.level},
          ${chartValues.bpm},
          ${chartValues.offset},
          ${pkg.coverUrl},
          ${pkg.chartUrl},
          ${pkg.audioUrl},
          ${uploaderId},
          'pending',
          ${chartValues.description},
          ${allowAiLearning},
          ${pkg.metaUrl},
          ${pkg.extraUrl},
          ${JSON.stringify(pkg.manifest)}
        )
        RETURNING id
      `;

      try {
        await Promise.allSettled([
          invalidateChartCaches(rows[0].id),
          cache.invalidatePattern(`users:detail:${uploaderId}:*`),
        ]);
        try { localCache.delPrefix('users:'); } catch { /* best-effort */ }
      } catch (cacheError) {
        console.error('Cache invalidation error after chart upload:', cacheError);
      }

      const responsePayload = { message: 'Upload successful', id: rows[0].id, packageId };
      if (pkg.metaMissing) {
        responsePayload.warning = 'meta.json not found in zip; chart/audio/cover resolved by type. A backfill may be needed.';
      }
      return res.status(200).json(responsePayload);
    } catch (error) {
      console.error(error);
      return handleUploadError(res, req, error);
    }
  }

  if (type === 'chart') {

    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: 'Unauthorized' });

    const token = authHeader.split(' ')[1];
    let user;
    try {
      user = jwt.verify(token, JWT_SECRET);
    } catch { return res.status(401).json({ error: 'Invalid token' }); }

    const form = formidable({});

    try {
      const [fields, files] = await form.parse(req);

      const title = fields.title?.[0];
      const artist = fields.artist?.[0];
      const level = fields.level?.[0];
      const difficulty = fields.difficulty?.[0];
      const description = fields.description?.[0];
      const file = files.file?.[0];

      if (!title || !file) {
        return res.status(400).json({ error: 'Title and File are required' });
      }


      const fileBuffer = fs.readFileSync(file.filepath);
      const key = `charts/${Date.now()}-${file.originalFilename}`;

      await putObject({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
        Body: fileBuffer,
        ContentType: file.mimetype || 'application/octet-stream',
      });

      const url = `${R2_PUBLIC_DOMAIN}/${key}`;


      const v = fields.allow_ai_learning?.[0];
      const allowAiLearning = v === true || v === 'true' || v === '1';

      const { rows } = await sql`
        INSERT INTO Charts (title, artist, level, difficulty, chart_url, file_url, uploader_id, description, allow_ai_learning)
        VALUES (${title}, ${artist}, ${level}, ${difficulty}, ${url}, ${url}, ${user.id}, ${description}, ${allowAiLearning})
        RETURNING id
      `;


      try {
        await Promise.allSettled([
          invalidateChartCaches(rows[0].id),
          cache.invalidatePattern(`users:detail:${user.id}:*`),
        ]);
        try { localCache.delPrefix('users:'); } catch { /* best-effort */ }
      } catch (cacheError) {
        console.error('Cache invalidation error after chart upload:', cacheError);
      }

      return res.status(201).json({ message: 'Chart uploaded successfully', chartId: rows[0].id });
    } catch (error) {
      console.error(error);
      return handleUploadError(res, req, error);
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    return res.status(404).json({ error: 'Invalid upload type', typeReceived: type, query: req.query });
  }

  return res.status(404).json({ error: 'Invalid upload type' });
}
