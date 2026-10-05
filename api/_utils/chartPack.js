/* eslint-env node */
// chartPack.js — pure helpers for unpacking / slimming / manifesting a Milracle
// chart zip (meta.json + extra.json + assets) before uploading to R2.
//
// No network / DB access lives here: the caller passes an
// `upload(key, body, contentType)` callback so the same logic is unit-testable
// against a mock uploader. The exported small helpers (sanitizeZipPath,
// contentTypeFor, stripEditorFromChartBuffer, collectExtraReferences,
// buildMetaJsonFromChart, recoveredMetaKey) are also intended to be reused by
// the deploy-time backfill script for legacy charts.
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const META_JSON_NAME = 'meta.json';
export const EXTRA_JSON_NAME = 'extra.json';

// Generate a fresh, collision-resistant package id. Every object of one upload
// lives under `charts/{packageId}/...`.
export function makePackageId() {
  return `${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

// Backfill upload convention: a recovered meta.json for an existing chart row.
export function recoveredMetaKey(chartId) {
  return `charts/recovered/${chartId}/meta.json`;
}

// Sanitize a path recorded inside the zip. Returns a safe relative path using
// forward slashes, or null when the entry must be rejected (absolute path,
// `..` traversal, directory entry, or empty). Directory names are preserved.
export function sanitizeZipPath(entryName) {
  if (!entryName || typeof entryName !== 'string') return null;
  const normalized = entryName.replace(/\\/g, '/');
  // Reject absolute paths (POSIX) and Windows drive / UNC roots.
  if (normalized.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/');
  // Reject any `..` traversal segment.
  if (parts.some((p) => p === '..')) return null;
  const clean = parts.filter((p) => p !== '.' && p !== '').join('/');
  if (!clean) return null;
  return clean;
}

// Best-effort Content-Type from a file extension.
export function contentTypeFor(p) {
  const lower = (p || '').toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

// Reduce a reference string found inside extra.json to a comparable relative
// path, or null when it is not a local relative file reference.
function normalizeReference(v) {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (!s) return null;
  // Skip URLs / data URIs / protocol-relative references.
  if (/^(https?:|data:|blob:|mailto:)/i.test(s)) return null;
  if (s.startsWith('//')) return null;
  // strip query + hash
  s = s.split('?')[0].split('#')[0];
  if (!s) return null;
  s = s.replace(/\\/g, '/');
  s = s.replace(/^\.\//, '');
  s = s.replace(/^\/+/, '');
  if (!s || s.includes('..')) return null;
  return s;
}

// Walk an already-parsed extra.json object and return the set of zip-relative
// paths (from `knownPaths`) that it references. Used to tag assets in the
// manifest as `referenced`.
export function collectExtraReferences(obj, knownPaths) {
  const refs = new Set();
  if (!obj || typeof obj !== 'object') return refs;
  const known = Array.isArray(knownPaths) ? knownPaths.slice() : [];
  function consider(ref) {
    const n = normalizeReference(ref);
    if (!n) return;
    for (const k of known) {
      if (k === n || k.endsWith('/' + n)) refs.add(k);
    }
  }
  (function walk(v) {
    if (typeof v === 'string') {
      consider(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (v && typeof v === 'object') {
      for (const val of Object.values(v)) walk(val);
    }
  })(obj);
  return refs;
}

// Slim a playable chart JSON buffer for serving/player use. The player does
// not need the editor's undo history, but other code may depend on the editor
// shell (e.g. editor_version), so we keep the shell and empty the history
// array instead of deleting the whole `editor` key.
//
// Only mutates when ALL of these hold:
//   - the buffer parses as a JSON object,
//   - it looks like a playable chart (has `fmt` and an array `lines`),
//   - `editor.history` exists and is a non-empty array.
// Otherwise it is a pure no-op (the original buffer is returned untouched,
// with no re-serialization). Parse / structural failures warn and return as-is.
export function normalizePlayableChartBuffer(buffer) {
  const before = buffer.length;
  let obj;
  try {
    obj = JSON.parse(buffer.toString('utf8'));
  } catch (e) {
    console.warn(`[chartPack] chart JSON parse failed, uploading as-is: ${e && e.message ? e.message : e}`);
    return { changed: false, buffer, before, after: before };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { changed: false, buffer, before, after: before };
  }
  // Structural guard: not a playable chart -> leave untouched.
  if (!('fmt' in obj) || !Array.isArray(obj.lines)) {
    console.warn('[chartPack] chart JSON lacks fmt/lines; treating as non-playable, leaving untouched');
    return { changed: false, buffer, before, after: before };
  }
  if (!obj.editor || !Array.isArray(obj.editor.history) || obj.editor.history.length === 0) {
    return { changed: false, buffer, before, after: before };
  }
  const removed = obj.editor.history.length;
  obj.editor = { ...obj.editor, history: [] };
  const out = Buffer.from(JSON.stringify(obj), 'utf8');
  console.log(
    `[chartPack] cleared editor.history (${removed} entries): ${before} -> ${out.length} bytes (saved ${before - out.length} bytes, ${(100 * (before - out.length) / before).toFixed(1)}%)`,
  );
  return { changed: true, before, after: out.length, buffer: out };
}

// Backwards-compatible alias; the canonical entry point is
// normalizePlayableChartBuffer (used by upload + the one-off backfill).
export const stripEditorFromChartBuffer = normalizePlayableChartBuffer;

// Rebuild a standard meta.json object for backfilling legacy rows: combines the
// chart.json top-level inline `meta` with the DB row's file URLs (used to
// derive chart_file / audio_file / image_file basenames).
export function buildMetaJsonFromChart(chartJson, dbRow = {}) {
  const base = chartJson && typeof chartJson === 'object' ? chartJson : {};
  const inlineMeta = base.meta && typeof base.meta === 'object' ? base.meta : {};
  const pick = (k) => {
    const v = inlineMeta[k] !== undefined ? inlineMeta[k] : base[k];
    return v !== undefined && v !== null ? v : null;
  };
  return {
    name: pick('name'),
    music_artist: pick('music_artist'),
    background_artist: pick('background_artist'),
    charter: pick('charter'),
    difficulty_name: pick('difficulty_name'),
    difficulty: pick('difficulty'),
    offset: pick('offset'),
    background_dim: pick('background_dim'),
    chart_file: dbRow.chart_url ? path.basename(dbRow.chart_url) : '',
    audio_file: dbRow.audio_url ? path.basename(dbRow.audio_url) : '',
    image_file: dbRow.cover_url ? path.basename(dbRow.cover_url) : '',
  };
}

// Resolve a user-supplied relative file reference (from meta.json) against the
// list of sanitized asset paths. Tolerates bare filenames / nested paths.
function resolveAssetPath(relPath, safeAssets) {
  if (!relPath) return null;
  const direct = safeAssets.find((a) => a.path === relPath);
  if (direct) return direct.path;
  const hit = safeAssets.find((a) => a.path.endsWith('/' + relPath));
  return hit ? hit.path : null;
}

// Core orchestrator. Given the raw zip entries and an async upload callback,
// uploads every safe asset under `charts/{packageId}/` and returns the URLs and
// the assets manifest. Does NOT touch the network itself.
//
// entries: Array<{ path: string (raw entryName), data: Buffer }>
// upload:  async (key, body, contentType) => Promise<string url>
export async function processChartPackage({ entries, packageId, upload }) {
  const prefix = `charts/${packageId}`;
  const warnings = [];

  // 1. Sanitize every entry; drop directories and unsafe (absolute / `..`) ones.
  const safeAssets = [];
  for (const e of entries) {
    const rel = sanitizeZipPath(e.path);
    if (!rel) {
      warnings.push(`Skipped unsafe/directory zip entry: ${e.path}`);
      continue;
    }
    safeAssets.push({ path: rel, data: e.data });
  }
  const byPath = new Map(safeAssets.map((a) => [a.path, a]));

  // 2. Locate + parse meta.json.
  let meta = {};
  let metaMissing = false;
  const metaAsset = byPath.get(META_JSON_NAME);
  if (metaAsset) {
    try {
      meta = JSON.parse(metaAsset.data.toString('utf8')) || {};
    } catch (e) {
      console.warn('[chartPack] invalid meta.json, ignoring:', e && e.message ? e.message : e);
      warnings.push('meta.json was invalid JSON');
    }
  } else {
    metaMissing = true;
    warnings.push('meta.json not found in zip; falling back to file-type detection');
    console.warn('[chartPack] meta.json missing in zip; chart/audio/cover resolved by type, meta_url will be null (backfill expected)');
  }

  // 3. Resolve chart/audio/cover relative paths (mirrors legacy fallback logic).
  let chartRel = meta.chart_file ? resolveAssetPath(meta.chart_file, safeAssets) : null;
  let audioRel = meta.audio_file ? resolveAssetPath(meta.audio_file, safeAssets) : null;
  let coverRel = meta.image_file ? resolveAssetPath(meta.image_file, safeAssets) : null;

  if (!chartRel) {
    const fallback = safeAssets.find((a) => a.path.endsWith('chart.json') || a.path.endsWith('level.json'));
    if (fallback) chartRel = fallback.path;
  }
  if (!coverRel) {
    const img = safeAssets.find((a) => /\.(jpe?g|png|webp|gif)$/i.test(a.path));
    if (img) coverRel = img.path;
  }
  if (!audioRel) {
    const aud = safeAssets.find((a) => /\.(mp3|ogg|wav|m4a)$/i.test(a.path));
    if (aud) audioRel = aud.path;
  }

  // 4. extra.json: parse + collect referenced asset paths.
  let extra = null;
  const extraAsset = byPath.get(EXTRA_JSON_NAME);
  if (extraAsset) {
    try {
      extra = JSON.parse(extraAsset.data.toString('utf8'));
    } catch (e) {
      console.warn('[chartPack] invalid extra.json, uploading verbatim:', e && e.message ? e.message : e);
      warnings.push('extra.json was invalid JSON');
    }
  }
  const referenced = collectExtraReferences(extra, safeAssets.map((a) => a.path));

  // 5. Slim the resolved chart file in-place (only if it is JSON). meta/extra
  //    are uploaded verbatim. chartRel is always a path present in byPath
  //    (exact meta ref or the type-based fallback), so look it up directly
  //    instead of scanning every asset.
  const chartAsset = chartRel ? byPath.get(chartRel) : null;
  if (chartAsset && /\.json$/i.test(chartAsset.path)) {
    const slim = normalizePlayableChartBuffer(chartAsset.data);
    chartAsset.data = slim.buffer;
  }

  // 6. Upload every safe asset under the package prefix, building the manifest.
  const manifest = [];
  const urlByPath = new Map();
  for (const asset of safeAssets) {
    const key = `${prefix}/${asset.path}`;
    const contentType = contentTypeFor(asset.path);
    let url;
    try {
      url = await upload(key, asset.data, contentType);
    } catch (e) {
      console.error('[chartPack] asset upload failed', { key, error: e && e.message ? e.message : e });
      throw e;
    }
    const entry = {
      path: asset.path,
      key,
      url,
      size: asset.data.length,
      contentType,
    };
    if (referenced.has(asset.path)) entry.referenced = true;
    manifest.push(entry);
    urlByPath.set(asset.path, url);
  }

  return {
    packageId,
    prefix,
    meta,
    metaMissing,
    hasExtra: !!extraAsset,
    metaUrl: urlByPath.get(META_JSON_NAME) || null,
    extraUrl: urlByPath.get(EXTRA_JSON_NAME) || null,
    chartUrl: chartRel ? urlByPath.get(chartRel) || null : null,
    audioUrl: audioRel ? urlByPath.get(audioRel) || null : null,
    coverUrl: coverRel ? urlByPath.get(coverRel) || null : null,
    manifest,
    warnings,
  };
}
