import { sql } from '@vercel/postgres';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import crypto from 'crypto';
import { r2, R2_BUCKET_NAME, R2_PUBLIC_DOMAIN, FILE_CDN_DOMAIN, putObject, rewritePublicUrl } from '../_utils/r2.js';
import { verifyToken } from '../_utils/auth.js';
import { decryptRecord, decryptRecordIfNeeded, isEncryptedRecord } from '../_utils/milracleCrypto.js';
import { parseAsar, readFile } from '../_utils/asar.js';
import { decompressZstd } from '../_utils/zstd.js';
import redis from '../_utils/redis.js';
import { applyCors } from '../_utils/http.js';

/* eslint-env node */
export const config = {
  api: {
    bodyParser: false,
  },
};

// Cache TTL (seconds). Uploads invalidate the namespace, because a new record
// can also evict older ones (per-chart cap).
const LIST_CACHE_TTL = 60;
const CACHE_NAMESPACE = 'records:*';

// Cloud cap: keep at most N records per (user, chart).
const MAX_PER_CHART = 4;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// TEXT columns: JSON fields may not always be strings, so stringify defensively.
const toText = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

// Numeric columns: tolerate missing/invalid values by storing NULL.
const toNumber = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const sha512Hex = (data) => crypto.createHash('sha512').update(data).digest('hex');

function keyFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const i = url.indexOf('/records/');
  return i === -1 ? null : url.substring(i + 1);
}

async function deleteR2ObjectByUrl(url) {
  if (!url || typeof url !== 'string') return;
  const candidates = [R2_PUBLIC_DOMAIN, 'https://file.starsriverorg.cn', 'http://file.starsriverorg.cn', FILE_CDN_DOMAIN].filter(Boolean);
  for (const host of candidates) {
    if (url.includes(host)) {
      const key = url.split(`${host}/`)[1];
      if (key) {
        try {
          await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
        } catch (e) {
          console.warn('Failed to delete R2 object for record', { key, error: e && e.message ? e.message : e });
        }
      }
      break;
    }
  }
}

async function getObjectBuffer(key, range) {
  const result = await r2.send(
    new GetObjectCommand(Object.assign({ Bucket: R2_BUCKET_NAME, Key: key }, range ? { Range: range } : null))
  );
  const body = Buffer.from(await result.Body.transformToByteArray());

  let total = null;
  if (typeof result.ContentRange === 'string') {
    const parsed = parseInt(result.ContentRange.split('/')[1], 10);
    if (Number.isFinite(parsed)) total = parsed;
  }
  if (!Number.isFinite(total) && typeof result.ContentLength === 'number') total = result.ContentLength;

  return { body, total };
}

/**
 * Records are stored as the plaintext produced by decrypting the client upload
 * with the local RSA private key, so clients never need the key. Legacy objects
 * that are still encrypted are decrypted on the fly and rewritten in plaintext.
 * Returns null when the stored object is already plaintext.
 */
async function loadPlaintextRecord(recordUrl) {
  const key = keyFromUrl(recordUrl);
  if (!key) return null;

  // Cheap probe: the 12-byte header is enough to tell both layouts apart.
  const { body: head, total } = await getObjectBuffer(key, 'bytes=0-11');
  if (!isEncryptedRecord(head, total)) return null;

  const { body: stored } = await getObjectBuffer(key);
  const { data, decrypted } = decryptRecordIfNeeded(stored);
  if (decrypted) {
    // Best-effort self-heal: a failure here must never break the response.
    putObject({ Bucket: R2_BUCKET_NAME, Key: key, Body: data, ContentType: 'application/octet-stream' }).catch((e) => {
      console.warn('records: failed to persist decrypted record', { key, error: e && e.message ? e.message : e });
    });
  }
  return data;
}

// Rebuild MilRecord::Properties from the typed columns for rows uploaded before
// the `props` column existed (best effort — the client JSON is authoritative).
function propsFromRow(row) {
  const props = {};
  const map = {
    username: row.username,
    user_id: row.game_user_id,
    chart_hash: row.chart_hash,
    chart_env: row.chart_env,
    game_version: row.game_version,
    modifiers: row.modifiers,
    grade: row.grade,
    score: row.score,
    score_accuracy: row.score_accuracy,
    score_exact_count: row.score_exact_count,
    score_perfect_count: row.score_perfect_count,
    score_great_count: row.score_great_count,
    score_good_count: row.score_good_count,
    score_bad_count: row.score_bad_count,
    score_miss_count: row.score_miss_count,
    score_fracture_exact_count: row.score_fracture_exact_count,
    score_fracture_miss_count: row.score_fracture_miss_count,
    played_at: row.played_at,
    extra_info: row.extra_info,
    online_id: row.online_id,
  };
  for (const [k, v] of Object.entries(map)) {
    if (v !== null && v !== undefined && v !== '') props[k] = v;
  }
  return props;
}

// GET /records item shape: { id, props, file_url, file_hash, create_time }
function rowToItem(row) {
  let props = null;
  if (row.props) {
    try {
      props = typeof row.props === 'string' ? JSON.parse(row.props) : row.props;
    } catch {
      props = null;
    }
  }
  if (!props || typeof props !== 'object') props = propsFromRow(row);

  let createTime = null;
  if (row.created_at) {
    const ms = new Date(row.created_at).getTime();
    if (Number.isFinite(ms)) createTime = ms / 1000;
  }

  return {
    id: row.id,
    props,
    file_url: rewritePublicUrl(row.record_url),
    file_hash: row.file_hash || '',
    create_time: createTime,
  };
}

function readPagination(query) {
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const requested = parseInt(query.limit, 10);
  const limit = Math.min(Math.max(Number.isFinite(requested) ? requested : DEFAULT_LIMIT, 1), MAX_LIMIT);
  return { page, limit, offset: (page - 1) * limit };
}

// The client uploads the encrypted record as a raw binary body
// (application/octet-stream) — no multipart form wrapping.
function readRawBody(req, maxBytes = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  let { action } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // `download` streams the record file itself, so it stays public (the client
  // fetches it from a plain link without extra headers).
  if (req.method === 'GET' && action === 'download') {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'Record ID is required' });

    try {
      const { rows } = await sql`SELECT id, record_url FROM Replays WHERE id = ${id}`;
      if (rows.length === 0 || !rows[0].record_url) return res.status(404).json({ error: 'Record not found' });

      const recordUrl = rows[0].record_url;
      // Plaintext records (the normal case) are served straight from R2/CDN;
      // anything still encrypted is decrypted with the local RSA private key.
      const plaintext = await loadPlaintextRecord(recordUrl).catch((e) => {
        console.warn('records:download plaintext check failed, falling back to redirect', {
          id,
          error: e && e.message ? e.message : e,
        });
        return null;
      });

      if (!plaintext) return res.redirect(rewritePublicUrl(recordUrl));

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', plaintext.length);
      res.setHeader('Content-Disposition', `attachment; filename="record-${id}.bin"`);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.status(200).end(plaintext);
    } catch (error) {
      console.error('records:download error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'GET') {
    // Every other read requires a JWT.
    let viewer = null;
    try {
      viewer = verifyToken(req);
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + e.message });
    }

    if (action !== 'getsong' && action !== 'getall') {
      return res.status(400).json({ error: 'action must be "getsong" or "getall"' });
    }

    try {
      const { page, limit, offset } = readPagination(req.query);

      // 只允许读取自己的 Replays：props 含 username/game_user_id 等个人信息，
      // 全表浏览属于越权；游戏客户端同步的也是本人数据
      const conditions = ['user_id = $1'];
      const params = [viewer.id];
      let p = 2;

      if (action === 'getsong') {
        const chartId = String(req.query.chartId || '').trim();
        if (!chartId) return res.status(400).json({ error: 'chartId is required' });

        const numericId = parseInt(chartId, 10);
        if (Number.isFinite(numericId)) {
          conditions.push(`chart_id = $${p}`);
          params.push(numericId);
        } else {
          conditions.push(`chart_hash = $${p}`);
          params.push(chartId);
        }
        p++;
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;
      // getsong: best scores first; getall: newest first.
      const orderClause = action === 'getsong'
        ? 'ORDER BY COALESCE(score, -1) DESC, created_at DESC'
        : 'ORDER BY created_at DESC';

      const cache = (await import('../_utils/cache.js')).default;
      // 缓存键必须包含用户身份：否则会把 A 的 Replays 缓存返回给 B
      const cacheKey = redis.key(`records:list:${action}:user:${viewer.id}:${params.join(',')}:${page}:${limit}`);

      const cached = await cache.get(cacheKey);
      if (cached) return res.status(200).json({ data: cached });

      const { rows: countRows } = await sql.query(
        `SELECT COUNT(*) AS count FROM Replays ${whereClause}`,
        params
      );
      const total = parseInt(countRows[0] && countRows[0].count, 10) || 0;

      const { rows } = await sql.query(
        `SELECT * FROM Replays ${whereClause} ${orderClause} LIMIT $${p} OFFSET $${p + 1}`,
        [...params, limit, offset]
      );

      const payload = { items: rows.map(rowToItem), total };
      await cache.set(cacheKey, payload, LIST_CACHE_TTL);
      return res.status(200).json({ data: payload });
    } catch (error) {
      console.error('records:list error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  if (req.method === 'POST') {
    if (action !== 'upload') return res.status(400).json({ error: 'action must be "upload"' });

    let userId;
    try {
      userId = verifyToken(req).id;
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + e.message });
    }

    let buffer;
    try {
      buffer = await readRawBody(req);
    } catch (e) {
      return res.status(400).json({ error: 'Failed to read request body: ' + (e && e.message ? e.message : String(e)) });
    }
    if (!buffer || buffer.length === 0) return res.status(400).json({ error: 'No data uploaded' });

    // Anything that fails validation is treated as untrusted/suspicious content.
    // The concrete reason is only exposed outside production.
    const reject = (reason) => res.status(422).json(
      process.env.NODE_ENV !== 'production'
        ? { error: 'Rejected: suspicious content', reason }
        : { error: 'Rejected: suspicious content' }
    );

    try {
      let decrypted;
      let asar;
      try {
        decrypted = decryptRecord(buffer);
        asar = parseAsar(decrypted);
      } catch {
        return reject('Cannot decrypt or parse the record');
      }

      const metaBuf = readFile(asar, 'meta');
      const hitBuf = readFile(asar, 'hit-objects');
      const traceBuf = readFile(asar, 'input-trace');
      if (!metaBuf || !hitBuf || !traceBuf) return reject('Record is missing required entries');

      let meta;
      try {
        meta = JSON.parse(metaBuf.toString('utf8'));
      } catch {
        return reject('Malformed meta');
      }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return reject('Malformed meta');

      let hitObjects;
      let inputTrace;
      try {
        hitObjects = decompressZstd(hitBuf);
      } catch {
        return reject('Failed to decompress hit-objects');
      }
      try {
        inputTrace = decompressZstd(traceBuf);
      } catch {
        return reject('Failed to decompress input-trace');
      }

      const chartHash = (meta.chart_hash || meta.chart_id || '').toString();
      const chartIdRaw = String(req.query.chartId || '').trim();
      const chartIdNum = parseInt(chartIdRaw, 10);
      const chartId = Number.isFinite(chartIdNum) ? chartIdNum : null;

      // file_hash is the SHA-512 of the plaintext record that file_url serves.
      const fileHash = sha512Hex(decrypted);

      const now = Date.now();
      const recordKey = `records/${now}-${userId}-record.bin`;
      const hitObjectsKey = `records/${now}-${userId}-hit-objects.bin`;
      const inputTraceKey = `records/${now}-${userId}-input-trace.bin`;

      await putObject({ Bucket: R2_BUCKET_NAME, Key: recordKey, Body: decrypted, ContentType: 'application/octet-stream' });
      await putObject({ Bucket: R2_BUCKET_NAME, Key: hitObjectsKey, Body: hitObjects, ContentType: 'application/octet-stream' });
      await putObject({ Bucket: R2_BUCKET_NAME, Key: inputTraceKey, Body: inputTrace, ContentType: 'application/octet-stream' });

      const recordUrl = `${R2_PUBLIC_DOMAIN}/${recordKey}`;
      const hitObjectsUrl = `${R2_PUBLIC_DOMAIN}/${hitObjectsKey}`;
      const inputTraceUrl = `${R2_PUBLIC_DOMAIN}/${inputTraceKey}`;

      try {
        const { rows } = await sql`
          INSERT INTO Replays (
            user_id, chart_id, chart_hash, username, game_user_id, chart_env, game_version,
            modifiers, grade, score, score_accuracy,
            score_exact_count, score_perfect_count, score_great_count, score_good_count,
            score_bad_count, score_miss_count, score_fracture_exact_count, score_fracture_miss_count,
            played_at, extra_info, online_id, props, file_hash,
            record_url, hit_objects_url, input_trace_url
          )
          VALUES (
            ${userId}, ${chartId}, ${chartHash}, ${toText(meta.username)}, ${toText(meta.user_id)},
            ${toText(meta.chart_env)}, ${toText(meta.game_version)},
            ${toText(meta.modifiers)}, ${toText(meta.grade)}, ${toNumber(meta.score)}, ${toNumber(meta.score_accuracy)},
            ${toNumber(meta.score_exact_count)}, ${toNumber(meta.score_perfect_count)}, ${toNumber(meta.score_great_count)}, ${toNumber(meta.score_good_count)},
            ${toNumber(meta.score_bad_count)}, ${toNumber(meta.score_miss_count)}, ${toNumber(meta.score_fracture_exact_count)}, ${toNumber(meta.score_fracture_miss_count)},
            ${toText(meta.played_at)}, ${toText(meta.extra_info)}, ${toText(meta.online_id)}, ${toText(meta)}, ${fileHash},
            ${recordUrl}, ${hitObjectsUrl}, ${inputTraceUrl}
          )
          RETURNING id
        `;
        const newId = rows[0].id;

        // Per-chart cloud cap: keep at most MAX_PER_CHART records per (user, chart).
        // Priority for keeping: highest score first, then most recently uploaded.
        const capConditions = ['user_id = $1'];
        const capParams = [userId];
        let cp = 2;
        if (chartId !== null && chartHash) {
          capConditions.push(`(chart_id = $${cp} OR chart_hash = $${cp + 1})`);
          capParams.push(chartId, chartHash);
        } else if (chartId !== null) {
          capConditions.push(`chart_id = $${cp}`);
          capParams.push(chartId);
        } else if (chartHash) {
          capConditions.push(`chart_hash = $${cp}`);
          capParams.push(chartHash);
        }

        // Without any chart identity the cap cannot be scoped: skip it instead
        // of trimming the user's records across unrelated charts.
        if (capConditions.length > 1) {
          const { rows: all } = await sql.query(
            `SELECT id, record_url, hit_objects_url, input_trace_url
             FROM Replays
             WHERE ${capConditions.join(' AND ')}
             ORDER BY COALESCE(score, -1) DESC, created_at DESC`,
            capParams
          );
          const stale = all.slice(MAX_PER_CHART);
          if (stale.length) {
            // 原实现在循环里串行 await：每条待清理记录要跑 3 次 R2 删除 + 1 次 DB 删除，
            // 全部排队执行。改为 R2 删除并行 + DB 单条批量删除：
            // N×(3+1) 次串行往返 → 1 轮并行 + 1 条 SQL。
            await Promise.all(
              stale.flatMap((old) => [
                deleteR2ObjectByUrl(old.record_url),
                deleteR2ObjectByUrl(old.hit_objects_url),
                deleteR2ObjectByUrl(old.input_trace_url),
              ])
            );
            await sql.query(
              `DELETE FROM Replays WHERE id = ANY($1::int[])`,
              [stale.map((old) => old.id)]
            );
          }
        }

        // Cache invalidation must never fail an otherwise successful upload.
        try {
          const cache = (await import('../_utils/cache.js')).default;
          await cache.invalidatePattern(CACHE_NAMESPACE);
        } catch (e) {
          console.warn('records: cache invalidation failed', e && e.message ? e.message : e);
        }

        return res.status(200).json({ data: { id: newId } });
      } catch (e) {
        // The DB write failed after uploading; clean up the artifacts we just created.
        await deleteR2ObjectByUrl(recordUrl);
        await deleteR2ObjectByUrl(hitObjectsUrl);
        await deleteR2ObjectByUrl(inputTraceUrl);
        throw e;
      }
    } catch (error) {
      console.error('records:upload error:', error);
      return res.status(500).json({ error: process.env.NODE_ENV !== 'production' ? (error.message || String(error)) : 'Internal Server Error' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
