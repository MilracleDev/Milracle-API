import logger from '../_utils/logger.js';
import { sql } from '@vercel/postgres';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../_utils/config.js';

import { Buffer } from 'node:buffer';
import { rewritePublicUrl } from '../_utils/r2.js';
import redis from '../_utils/redis.js';
import cache from '../_utils/cache.js';
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';

// Helper: fetch with timeout and optional retries
async function fetchWithTimeout(url, options = {}, timeoutMs = 5000, retries = 0) {
  let attempt = 0;
  const backoff = (n) => Math.min(1000 * Math.pow(2, n), 5000);
  while (true) {
    attempt++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const mergedOpts = Object.assign({}, options, { signal: controller.signal });
      const res = await fetch(url, mergedOpts);
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      // Retry only on timeout/abort or network errors (not on 4xx/5xx responses)
      if (attempt <= retries) {
        const wait = backoff(attempt - 1);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      // rethrow for caller to handle
      throw err;
    }
  }
}

const DEFAULT_META_CACHE_TTL = process.env.CONVERT_ZIP_META_CACHE_TTL_SECONDS ? parseInt(process.env.CONVERT_ZIP_META_CACHE_TTL_SECONDS, 10) : 300; // 5 minutes by default
const STALE_REVALIDATE_SECONDS = process.env.CONVERT_ZIP_STALE_REVALIDATE_SECONDS ? parseInt(process.env.CONVERT_ZIP_STALE_REVALIDATE_SECONDS, 10) : 60; // when cached age > this, trigger background refresh
const REFRESH_LOCK_TTL_SECONDS = process.env.CONVERT_ZIP_REFRESH_LOCK_TTL_SECONDS ? parseInt(process.env.CONVERT_ZIP_REFRESH_LOCK_TTL_SECONDS, 10) : 10; // prevent multiple parallel refreshes

function publicMeta(meta) {
  const { _cachedAt, ...result } = meta;
  return result;
}

async function ensureChartJson(meta) {
  if (meta.chartJson || !meta.chartUrl || !meta.chartUrl.toLowerCase().endsWith('.json')) return;
  try {
    const chartRes = await fetchWithTimeout(meta.chartUrl, {}, 5000, 1);
    if (chartRes && chartRes.ok) meta.chartJson = await chartRes.text();
  } catch (err) {
    console.warn('convert-zip: failed to hydrate chart JSON for cached meta', err && err.message ? err.message : err);
  }
}

// Handle chart metadata (download disabled): /api/v2/convert-zip?chartId=xxx&source=phizone|local
export default async function handler(request, response) {
  if (applyCors(request, response)) return;
  attachTiming(request, response, 'convert-zip');

  // Only GET is supported for metadata; POST (previously allowed) is removed
  // to simplify the interface and avoid accidental heavy operations.
  if (request.method !== 'GET') {
    return response.status(405).json({ error: 'Method not allowed; only GET is supported' });
  }

  const chartId = request.body?.chartId || request.query?.chartId;
  const source = request.body?.source || request.query?.source;

  if (!chartId) {
    return response.status(400).json({ error: 'Chart ID is required' });
  }

  // Server-side zip download is intentionally DISABLED (it caused excessive
  // server load). Reject this BEFORE any cache lookup so a hot cache hit still
  // returns 403 instead of 200 metadata. OPTIONS / method checks above are
  // unaffected.
  const query = request.query || {};
  const wantsDownload = query.download === '1' || query.format === 'zip';
  if (wantsDownload) {
    return response.status(403).json({ error: 'Server-side download is disabled. Use metadata endpoint (default) and assemble on client.' });
  }

  const includeInlineCoverRequest = !!(request.query && (request.query.inlineCover === '1' || request.query.coverInline === '1' || request.query.inline === '1'));
  const includeChartJson = !!(request.query && (request.query.includeChartJson === '1' || request.query.chartJson === '1'));

  try {
    // Prepare cache key early so we can short-circuit if cached
    const cacheKey = redis.key(`convert-zip:meta:v2:${chartId}:${source}:json:${includeChartJson ? 1 : 0}:cover:${includeInlineCoverRequest ? 1 : 0}`);
    const ttlSeconds = process.env.CONVERT_ZIP_META_CACHE_TTL_SECONDS ? parseInt(process.env.CONVERT_ZIP_META_CACHE_TTL_SECONDS, 10) : DEFAULT_META_CACHE_TTL;

    // Prefer fast in-process local cache first
    const localCache = (await import('../_utils/localCache.js')).default;
    try {
      const localStart = Date.now();
      const localHit = localCache.get(cacheKey);
      const localMs = Date.now() - localStart;
      if (localHit) {
        logger.info(`[timing:phase] convert-zip local_cache_get ${cacheKey} ${localMs}ms hit`);
        // rewrite urls to reflect current CDN config
        localHit.chartUrl = rewritePublicUrl(localHit.chartUrl);
        localHit.audioUrl = rewritePublicUrl(localHit.audioUrl);
        localHit.coverUrl = rewritePublicUrl(localHit.coverUrl);
        // Older cached payloads may predate these fields; default to null.
        localHit.metaUrl = rewritePublicUrl(localHit.metaUrl || null);
        localHit.extraUrl = rewritePublicUrl(localHit.extraUrl || null);
        if (includeInlineCoverRequest && localHit.coverUrl) {
          try {
            const coverFetchStart = Date.now();
            const coverRes = await fetchWithTimeout(localHit.coverUrl, {}, 3000, 1);
            const coverFetchMs = Date.now() - coverFetchStart;
            logger.info(`[timing:phase] convert-zip cover_fetch ${cacheKey} ${coverFetchMs}ms`);
            if (coverRes && coverRes.ok) {
              const coverBuffer = await coverRes.arrayBuffer();
              const ext = localHit.coverUrl.match(/\.(jpg|jpeg|png)$/i)?.[1] || 'jpg';
              const mime = coverRes.headers.get('content-type') || (ext === 'png' ? 'image/png' : 'image/jpeg');
              localHit.coverData = `data:${mime};base64,` + Buffer.from(coverBuffer).toString('base64');
            } else {
              localHit.coverData = null;
            }
          } catch (e) {
            console.warn('convert-zip: failed to fetch inline cover for cached meta (local)', e && e.message ? e.message : e);
            localHit.coverData = null;
          }
        }

        if (includeChartJson) await ensureChartJson(localHit);
        else localHit.chartJson = null;
        if (!includeInlineCoverRequest) localHit.coverData = null;
        logger.log('convert-zip: returning cached meta (local)', cacheKey);
        return response.status(200).json({ data: publicMeta(localHit) });
      }
      logger.info(`[timing:phase] convert-zip local_cache_get ${cacheKey} ${localMs}ms miss`);
    } catch (e) {
      console.warn('convert-zip: local cache check failed', e && e.message ? e.message : e);
    }

    // If not in local cache, consult Redis-backed cache
    const cacheGetStart = Date.now();
    const cached = await cache.get(cacheKey);
    const cacheGetMs = Date.now() - cacheGetStart;
    logger.info(`[timing:phase] convert-zip cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

    // If Redis was slow, prefer serving a stale local copy (if available) and
    // schedule a background refresh to populate remote cache.
    try {
      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          // schedule background refresh
          (async () => {
            try {
              let freshMeta = null;
              if (source === 'phizone' || chartId.startsWith('pz-')) {
                const realId = chartId.replace('pz-', '');
                try {
                  const r = await fetchWithTimeout(`https://api.phizone.cn/charts/${realId}`, {}, 4000, 1);
                  if (r && r.ok) {
                    const j = await r.json().catch(() => null);
                    const d = j && j.data ? j.data : null;
                    if (d) {
                      freshMeta = {
                        chartUrl: rewritePublicUrl(d.file || null),
                        audioUrl: rewritePublicUrl(d.song?.file || null),
                        coverUrl: rewritePublicUrl(d.illustration || d.song?.illustration || null),
                        title: d.title || d.song?.title || null,
                        isZip: (d.file || '').toLowerCase().endsWith('.zip'),
                        _cachedAt: Date.now()
                      };
                    }
                  }
                } catch { /* ignore */ }
              } else {
                try {
                  const { rows } = await sql`
                    SELECT c.chart_url, c.meta_url, c.extra_url, c.audio_url, c.cover_url, c.title
                    FROM charts c
                    WHERE c.id = ${chartId}
                  `;
                  if (rows && rows.length) {
                    const chartRow = rows[0];
                    freshMeta = {
                      chartUrl: rewritePublicUrl(chartRow.chart_url || null),
                      audioUrl: rewritePublicUrl(chartRow.audio_url || null),
                      coverUrl: rewritePublicUrl(chartRow.cover_url || null),
                      metaUrl: rewritePublicUrl(chartRow.meta_url || null),
                      extraUrl: rewritePublicUrl(chartRow.extra_url || null),
                      title: chartRow.title || null,
                      isZip: (chartRow.chart_url || '').toLowerCase().endsWith('.zip'),
                      _cachedAt: Date.now()
                    };
                  }
                } catch { /* ignore */ }
              }

              if (freshMeta) {
                await cache.set(cacheKey, freshMeta, ttlSeconds);
                try { localCache.set(cacheKey, freshMeta, 30); } catch { /* best-effort: ignore */ }
                logger.info('convert-zip: background refresh (stale-serve) completed', cacheKey);
              }
            } catch {
              /* ignore */
            }
          })();

          // Rewrite URLs to current CDN config before serving the stale copy;
          // older cached payloads may predate the package fields.
          stale.chartUrl = rewritePublicUrl(stale.chartUrl);
          stale.audioUrl = rewritePublicUrl(stale.audioUrl);
          stale.coverUrl = rewritePublicUrl(stale.coverUrl);
          stale.metaUrl = rewritePublicUrl(stale.metaUrl || null);
          stale.extraUrl = rewritePublicUrl(stale.extraUrl || null);
          if (includeChartJson) await ensureChartJson(stale);
          else stale.chartJson = null;
          if (!includeInlineCoverRequest) stale.coverData = null;
          logger.log('convert-zip: serving stale local meta due to slow redis', cacheKey);
          return response.status(200).json({ data: publicMeta(stale) });
        }
      }
    } catch (e) {
      console.warn('convert-zip: stale serve handling error', e && e.message ? e.message : e);
    }

    if (cached) {
      // rewrite urls in case CDN config changed since cache write
      cached.chartUrl = rewritePublicUrl(cached.chartUrl);
      cached.audioUrl = rewritePublicUrl(cached.audioUrl);
      cached.coverUrl = rewritePublicUrl(cached.coverUrl);
      // Older cached payloads may predate these fields; default to null.
      cached.metaUrl = rewritePublicUrl(cached.metaUrl || null);
      cached.extraUrl = rewritePublicUrl(cached.extraUrl || null);

      if (includeInlineCoverRequest && cached.coverUrl) {
        // fetch inline cover only for this response (do not store in cached payload)
        try {
          // short timeout, one retry
          const coverFetchStart = Date.now();
          const coverRes = await fetchWithTimeout(cached.coverUrl, {}, 3000, 1);
          const coverFetchMs = Date.now() - coverFetchStart;
          logger.info(`[timing:phase] convert-zip cover_fetch ${cacheKey} ${coverFetchMs}ms`);
          if (coverRes && coverRes.ok) {
            const coverBuffer = await coverRes.arrayBuffer();
            const ext = cached.coverUrl.match(/\.(jpg|jpeg|png)$/i)?.[1] || 'jpg';
            const mime = coverRes.headers.get('content-type') || (ext === 'png' ? 'image/png' : 'image/jpeg');
            cached.coverData = `data:${mime};base64,` + Buffer.from(coverBuffer).toString('base64');
          } else {
            cached.coverData = null;
          }
        } catch (e) {
          console.warn('convert-zip: failed to fetch inline cover for cached meta', e && e.message ? e.message : e);
          cached.coverData = null;
        }
      }

      // Stale-While-Revalidate: if cached is old, try to refresh in background.
      try {
        const now = Date.now();
        const cachedAt = cached._cachedAt || 0;
        const ageSec = Math.floor((now - cachedAt) / 1000);
        if (ageSec > STALE_REVALIDATE_SECONDS) {
          const lockKey = redis.key(`convert-zip:refresh-lock:${chartId}:${source}`);
          const lockOk = await redis.set(lockKey, '1', 'EX', REFRESH_LOCK_TTL_SECONDS, 'NX');
          if (lockOk) {
            // fire-and-forget background refresh
            (async () => {
              const start = Date.now();
              try {
                let freshChartUrl = null, freshAudioUrl = null, freshCoverUrl = null, freshTitle = null, freshIsZip = false;
                let freshMetaUrl = null, freshExtraUrl = null;
                if (source === 'phizone' || chartId.startsWith('pz-')) {
                  const realId = chartId.replace('pz-', '');
                  try {
                    try {
                      const phizoneStart = Date.now();
                      const r = await fetchWithTimeout(`https://api.phizone.cn/charts/${realId}`, {}, 4000, 1);
                      const phizoneMs = Date.now() - phizoneStart;
                      logger.info(`[timing:phase] convert-zip phizone_fetch ${cacheKey} ${phizoneMs}ms`);
                      if (r && r.ok) {
                        const j = await r.json().catch(() => null);
                        const d = j && j.data ? j.data : null;
                        if (d) {
                          freshChartUrl = d.file;
                          freshIsZip = (freshChartUrl || '').toLowerCase().endsWith('.zip');
                          freshAudioUrl = d.song?.file;
                          freshCoverUrl = d.illustration || d.song?.illustration;
                          freshTitle = d.title || d.song?.title || 'Unknown';
                        }
                      }
                    } catch (err) {
                      console.warn('convert-zip: background phizone fetch failed', err && err.message ? err.message : err);
                    }
                  } catch (err) {
                    console.warn('convert-zip: background phizone fetch failed', err && err.message ? err.message : err);
                  }
                } else {
                  try {
                    const dbStart = Date.now();
                    const { rows } = await sql`
                      SELECT c.chart_url, c.meta_url, c.extra_url, c.audio_url, c.cover_url, c.title
                      FROM charts c
                      WHERE c.id = ${chartId}
                    `;
                    const dbMs = Date.now() - dbStart;
                    logger.info(`[timing:phase] convert-zip background db_fetch ${cacheKey} ${dbMs}ms`);
                    if (rows && rows.length) {
                      const chartRow = rows[0];
                      freshChartUrl = chartRow.chart_url;
                      freshIsZip = (freshChartUrl || '').toLowerCase().endsWith('.zip');
                      freshAudioUrl = chartRow.audio_url;
                      freshCoverUrl = chartRow.cover_url;
                      freshMetaUrl = chartRow.meta_url;
                      freshExtraUrl = chartRow.extra_url;
                      freshTitle = chartRow.title || null;
                    }
                  } catch (err) {
                    console.warn('convert-zip: background db fetch failed', err && err.message ? err.message : err);
                  }
                }

                const freshMeta = {
                  chartUrl: rewritePublicUrl(freshChartUrl || null),
                  chartJson: null,
                  audioUrl: rewritePublicUrl(freshAudioUrl || null),
                  coverUrl: rewritePublicUrl(freshCoverUrl || null),
                  coverData: null,
                  metaUrl: rewritePublicUrl(freshMetaUrl || null),
                  extraUrl: rewritePublicUrl(freshExtraUrl || null),
                  title: freshTitle || null,
                  isZip: !!freshIsZip,
                  _cachedAt: Date.now(),
                };
                await cache.set(cacheKey, freshMeta, ttlSeconds);
                try { localCache.set(cacheKey, freshMeta, 30); } catch { /* best-effort: ignore */ }
                const took = Date.now() - start;
                logger.log('convert-zip: background refreshed meta', cacheKey, 'tookMs', took);
              } catch (err) {
                console.warn('convert-zip: background refresh error', err && err.message ? err.message : err);
              } finally {
                try { await redis.del(lockKey); } catch { /* ignore */ }
              }
            })();
          }
        }
      } catch (err) {
        console.warn('convert-zip: background refresh scheduling failed', err && err.message ? err.message : err);
      }

      if (includeChartJson) await ensureChartJson(cached);
      else cached.chartJson = null;
      if (!includeInlineCoverRequest) cached.coverData = null;
      try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
      logger.log('convert-zip: returning cached metaResponse', cacheKey);
      return response.status(200).json({ data: publicMeta(cached) });
    }

    // start timer for this request so we can warn on slow responses
    const startTs = Date.now();

    // Fast metadata composition: do NOT fetch or parse chart JSON by default
    // (this is the main source of latency). Clients may pass `includeChartJson=1`
    // to request the slower path which will fetch chart JSON (no conversion).

    let chartData = null, audioUrl = null, coverUrl = null, title = null;
    let chartUrl = null;
    let metaUrl = null, extraUrl = null;
    let isZip = false;

    if (source === 'phizone' || chartId.startsWith('pz-')) {
      // Fetch metadata from PhiZone API (this is a small JSON and unavoidable
      // if cache miss), but we avoid fetching the actual chart file unless
      // explicitly requested by includeChartJson.
      const realId = chartId.replace('pz-', '');
      // Phizone metadata fetch with timeout/retry
      let res = null;
      try {
        res = await fetchWithTimeout(`https://api.phizone.cn/charts/${realId}`, {}, 4000, 1);
        if (!res || !res.ok) throw new Error('PhiZone chart not found');
      } catch (err) {
        console.warn('convert-zip: phizone metadata fetch failed', err && err.message ? err.message : err);
        return response.status(502).json({ error: 'Failed to fetch chart metadata from upstream' });
      }

      const json = await res.json();
      const data = json.data;

      chartUrl = data.file;
      const fileLower = (data.file || '').toLowerCase();
      isZip = fileLower.endsWith('.zip');

      if (includeChartJson && fileLower.endsWith('.json')) {
        try {
          // Return raw chart JSON (no conversion) to keep the endpoint fast.
          const chartRes = await fetchWithTimeout(data.file, {}, 5000, 1);
          if (chartRes && chartRes.ok) {
            chartData = await chartRes.text();
          } else {
            chartData = null;
          }
        } catch (err) {
          console.warn('convert-zip: failed to fetch phizone chart file for includeChartJson', err && err.message ? err.message : err);
          chartData = null;
        }
      }

      audioUrl = data.song?.file;
      coverUrl = data.illustration || data.song?.illustration;
      title = data.title || data.song?.title || 'Unknown';
    } else {
      // Fast path for local DB: don't fetch remote chart JSON by default
      const { rows } = await sql`
        SELECT c.chart_url, c.meta_url, c.extra_url, c.audio_url, c.cover_url, c.title, c.status, c.uploader_id
        FROM charts c
        WHERE c.id = ${chartId}
      `;

      if (rows.length === 0) {
        return response.status(404).json({ error: 'Chart not found' });
      }

      // 未上架谱面仅上传者本人与特权角色可转换（对齐 charts detail 的权限模型），
      // 防止未登录者枚举 pending/rejected 谱面的下载地址
      const chart = rows[0];
      if (chart.status && chart.status !== 'approved') {
        let viewer = null;
        try {
          const authHeader = request.headers.authorization;
          if (authHeader) viewer = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        } catch { viewer = null; }
        const privileged = viewer && (viewer.role === 'admin' || viewer.role === 'reviewer' || viewer.role === 'moderator');
        if (!viewer || (viewer.id !== chart.uploader_id && !privileged)) {
          return response.status(404).json({ error: 'Chart not found' });
        }
      }
      chartUrl = chart.chart_url;
      metaUrl = chart.meta_url || null;
      extraUrl = chart.extra_url || null;
      const fileUrlLower = (chartUrl || '').toLowerCase();
      isZip = fileUrlLower.endsWith('.zip');

      // Only fetch chart JSON if explicitly requested; return raw JSON text (no conversion)
      if (includeChartJson && chartUrl && fileUrlLower.endsWith('.json')) {
        try {
          const chartRes = await fetchWithTimeout(chartUrl, {}, 5000, 1);
          if (chartRes && chartRes.ok) chartData = await chartRes.text();
          else chartData = null;
        } catch (err) {
          console.warn('convert-zip: failed to fetch local chart file for includeChartJson', err && err.message ? err.message : err);
          chartData = null;
        }
      }

      audioUrl = chart.audio_url;
      coverUrl = chart.cover_url;
      title = chart.title || null;
    }

    // We intentionally do NOT build or return ZIP files any more (download
    // disabled; the early wantsDownload 403 above short-circuits such requests).
    // Instead the metadata (chartUrl/audioUrl/coverUrl/title/isZip) is computed
    // and cached in Redis so clients can prefetch resources themselves.

    // Determine whether the caller asked for inline cover (may be expensive)
    const includeInlineCover = query.inlineCover === '1' || query.coverInline === '1' || query.inline === '1';

    // Only create coverBase64 if explicitly requested
    let coverBase64 = null;
    if (coverUrl && includeInlineCover) {
      try {
        const coverRes = await fetchWithTimeout(coverUrl, {}, 4000, 1);
        if (!coverRes || !coverRes.ok) {
          console.warn('convert-zip: cover fetch failed for inline request', coverUrl, coverRes ? coverRes.status : 'no-res');
        } else {
          const coverBuffer = await coverRes.arrayBuffer();
          const ext = coverUrl.match(/\.(jpg|jpeg|png)$/i)?.[1] || 'jpg';
          try {
            const mime = coverRes.headers.get('content-type') || (ext === 'png' ? 'image/png' : 'image/jpeg');
            coverBase64 = `data:${mime};base64,` + Buffer.from(coverBuffer).toString('base64');
          } catch (e) {
            console.warn('convert-zip: failed to create cover base64', e && e.message ? e.message : e);
          }
        }
      } catch (e) {
        console.error('convert-zip: Failed to fetch cover for inline', coverUrl, e && e.message ? e.message : e);
      }
    }

    // If no cover provided by backend, we keep coverUrl as null so clients
    // can decide on placeholder; if you want a fixed placeholder, add it
    // in the calling client instead of inflating server response size.

    // Otherwise return metadata for the client to fetch and package locally.
    const metaResponse = {
      chartUrl: chartUrl || null,
      // chartJson is only returned when the client explicitly requested
      // `includeChartJson=1`; otherwise we avoid fetching/processing it.
      chartJson: includeChartJson ? (chartData || null) : null,
      audioUrl: audioUrl || null,
      // If coverUrl is not provided, keep null; clients can use a placeholder
      // to avoid incorrect inlining and large responses.
      coverUrl: coverUrl || null,
      // Inline base64 image (data URL) only if explicitly requested using
      // query inlineCover=1 (disabled by default to keep responses fast).
      coverData: coverBase64 || null,
      // Standalone meta.json / extra.json URLs for the uploaded package (local
      // source only; phizone and legacy rows stay null).
      metaUrl: metaUrl || null,
      extraUrl: extraUrl || null,
      title: title || null,
      isZip: isZip,
    };

    // Rewrite returned URLs to CDN if configured
    metaResponse.chartUrl = rewritePublicUrl(metaResponse.chartUrl);
    metaResponse.audioUrl = rewritePublicUrl(metaResponse.audioUrl);
    metaResponse.coverUrl = rewritePublicUrl(metaResponse.coverUrl);
    metaResponse.metaUrl = rewritePublicUrl(metaResponse.metaUrl);
    metaResponse.extraUrl = rewritePublicUrl(metaResponse.extraUrl);

    // Cache the computed metaResponse for a short time to reduce origin load.
    try {
      // Store a minimal cached payload (no inline coverData) so we don't inflate cache size.
      const cacheValue = Object.assign({}, metaResponse, { chartJson: null, coverData: null, _cachedAt: Date.now() });
      await cache.set(cacheKey, cacheValue, ttlSeconds);
      try { localCache.set(cacheKey, cacheValue, 30); } catch { /* best-effort: ignore */ }
      // logger.log('convert-zip: cached meta', cacheKey);
    } catch (e) {
      console.warn('convert-zip: failed to cache metaResponse', e && e.message ? e.message : e);
    }

    // Return the cached (or freshly computed) metadata
    const tookMs = Date.now() - startTs;
    if (tookMs > 500) console.warn('convert-zip: slow meta generation', { chartId, tookMs });
    return response.status(200).json({ data: metaResponse });

  } catch (error) {
    console.error('Error creating chart zip:', error);
    return response.status(500).json({ error: 'Failed to create chart package' });
  }
}
