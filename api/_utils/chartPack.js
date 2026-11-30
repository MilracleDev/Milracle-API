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

// CommunityREM charts have no Milracle `fmt`/`lines` shell. Their playable
// payload is carried by chartStructure.tracks, so they must bypass both the
// editor-history slimmer and its non-playable warning.
export function isRemChart(obj) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj)
    && !('fmt' in obj)
    && !!obj.chartStructure && typeof obj.chartStructure === 'object'
    && Array.isArray(obj.chartStructure.tracks);
}

// Metadata fallback shared by the legacy zip and split-resource finalize
// flows. Explicit form fields always win; only missing fields use package
// metadata. CommunityREM offsets stay in milliseconds in pkg.meta and are
// converted here, at the database boundary.
export function resolveChartUploadValues(fields = {}, meta = {}) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const field = (name) => fields?.[name]?.[0];
  let offset = source.offset || 0;
  if (source.offsetUnit === 'ms') {
    const milliseconds = Number(source.offset);
    offset = Number.isFinite(milliseconds) ? milliseconds / 1000 : 0;
  }
  return {
    title: field('title') || source.name || 'Untitled',
    artist: field('artist') || source.music_artist || 'Unknown',
    charter: field('charter') || source.charter || 'Unknown',
    difficulty: field('difficulty') || source.difficulty_name || 'Easy',
    level: field('level') || source.difficulty || '1',
    bpm: field('bpm') || source.bpm || null,
    offset: field('offset') || offset,
    description: field('description') || source.description || '',
  };
}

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

// Reduce a reference string found inside extra.json or a REM chart to a
// comparable safe relative path, or null when it is not a local file reference.
function normalizeReference(v) {
  return normalizeAssetReference(v);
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
  // CommunityREM is already a playable chart and has no editor history to
  // slim. Return the original buffer without re-serializing or warning.
  if (isRemChart(obj)) {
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

// Normalize a metadata resource reference without allowing absolute paths,
// URL schemes, or `..` traversal. Query/hash fragments are not part of zip
// entry names and are removed before sanitizing.
function normalizeAssetReference(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) return null;
  return sanitizeZipPath(s.split('?')[0].split('#')[0]);
}

function hasAssetReference(v) {
  return typeof v === 'string' ? v.trim().length > 0 : v !== null && v !== undefined;
}

// Resolve a metadata reference relative to the chart directory. An exact
// same-directory/path match always wins; a unique safe suffix match handles
// packages that wrap the chart in an extra directory. Ambiguous suffix
// matches are rejected rather than chosen according to zip entry order.
function resolveAssetPath(relPath, safeAssets, baseDir = '', label = 'asset') {
  const rel = normalizeAssetReference(relPath);
  if (!rel) return null;
  const localPath = baseDir ? path.posix.join(baseDir, rel) : rel;
  const direct = safeAssets.find((a) => a.path === localPath);
  if (direct) return direct.path;
  const suffix = '/' + rel;
  const matches = safeAssets.filter((a) => a.path === rel || a.path.endsWith(suffix))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (matches.length === 1) return matches[0].path;
  if (matches.length > 1) {
    throw new Error(`Ambiguous ${label} reference "${relPath}": ${matches.map((a) => a.path).join(', ')}`);
  }
  return null;
}

// Legacy packages without explicit resource paths still use type detection.
// Prefer a unique file beside the chart, then a unique package-wide match.
// If detection remains ambiguous, choose the lexical first path and say so
// explicitly instead of silently depending on zip order.
function resolveAssetByType(pattern, safeAssets, baseDir, label, warnings) {
  const matches = safeAssets.filter((a) => pattern.test(a.path))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (matches.length === 0) return null;
  const local = matches.filter((a) => path.posix.dirname(a.path) === (baseDir || '.'));
  const candidates = local.length > 0 ? local : matches;
  if (candidates.length > 1) {
    warnings.push(`Multiple ${label} candidates found; using ${candidates[0].path} deterministically`);
  }
  return candidates[0].path;
}

// Select a chart deterministically when meta.json does not name one. A root
// chart wins over nested difficulty charts; multiple nested candidates are
// ambiguous and must not be selected by zip order.
function selectChartAsset(safeAssets, warnings) {
  const candidates = safeAssets.filter((a) => {
    const name = path.posix.basename(a.path).toLowerCase();
    return name === 'chart.json' || name === 'level.json';
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const root = candidates.filter((a) => path.posix.dirname(a.path) === '.');
  if (root.length > 0) {
    root.sort((a, b) => {
      const aRank = path.posix.basename(a.path).toLowerCase() === 'chart.json' ? 0 : 1;
      const bRank = path.posix.basename(b.path).toLowerCase() === 'chart.json' ? 0 : 1;
      return aRank - bRank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    });
    if (root.length > 1) {
      warnings.push(`Multiple root chart files found; using ${root[0].path} deterministically`);
    }
    return root[0].path;
  }
  if (candidates.length === 1) return candidates[0].path;
  if (candidates.length > 1) {
    throw new Error(`Multiple chart.json/level.json files found without a root chart: ${candidates.map((a) => a.path).join(', ')}`);
  }
  return null;
}

// Map CommunityREM inline metadata to the meta.json shape consumed by the
// upload paths. Resource references remain relative to chart.json; offset is
// deliberately kept in its original milliseconds and tagged for the DB
// boundary conversion.
function buildRemMeta(chartJson, chartRel) {
  const inline = chartJson.meta && typeof chartJson.meta === 'object' && !Array.isArray(chartJson.meta)
    ? chartJson.meta : {};
  const value = (key) => inline[key] !== null && inline[key] !== undefined ? inline[key] : null;
  const resource = (...keys) => {
    for (const key of keys) {
      const candidate = inline[key] !== undefined ? inline[key] : chartJson[key];
      if (hasAssetReference(candidate)) return candidate;
    }
    return null;
  };
  return {
    name: value('musicTitle'),
    music_artist: value('musicAuthor'),
    background_artist: value('artworkAuthor'),
    charter: value('chartAuthor'),
    difficulty_name: value('difficultyCode'),
    difficulty: value('difficultyLevel'),
    offset: value('offset'),
    offsetUnit: 'ms',
    bpm: chartJson.bpm !== null && chartJson.bpm !== undefined ? chartJson.bpm : value('bpm'),
    description: value('description'),
    chart_file: chartRel,
    audio_file: resource(
      'audio_file', 'audioFile', 'audioPath', 'music_file', 'musicFile', 'musicPath', 'musicFilePath',
      'song_file', 'songFile', 'songPath', 'music',
    ),
    image_file: resource(
      'image_file', 'imageFile', 'imagePath', 'cover_file', 'coverFile', 'coverPath',
      'coverImage', 'coverImagePath', 'background_file', 'backgroundFile', 'backgroundPath',
      'backgroundImage', 'backgroundImagePath', 'artworkFile', 'artworkPath', 'artworkFilePath',
      'illustrationFile', 'illustrationPath', 'illustration', 'background',
    ),
  };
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
  const seenPaths = new Set();
  for (const e of entries) {
    const rel = sanitizeZipPath(e.path);
    if (!rel) {
      warnings.push(`Skipped unsafe/directory zip entry: ${e.path}`);
      continue;
    }
    if (seenPaths.has(rel)) throw new Error(`Duplicate normalized asset path: ${rel}`);
    seenPaths.add(rel);
    safeAssets.push({ path: rel, data: e.data });
  }
  const byPath = new Map(safeAssets.map((a) => [a.path, a]));

  // 2. Locate + parse root meta.json. When it is absent, defer the warning
  //    until after checking whether chart.json carries CommunityREM metadata.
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
  }

  // 3. Resolve the chart first. REM resource paths are relative to this file,
  //    not to the zip root. Explicit meta.json references keep their legacy
  //    root-relative meaning; otherwise root chart.json wins deterministically.
  const explicitChart = meta.chart_file ? resolveAssetPath(meta.chart_file, safeAssets, '', 'chart') : null;
  if (meta.chart_file && !explicitChart) throw new Error(`Chart reference not found: ${meta.chart_file}`);
  const chartRel = explicitChart || selectChartAsset(safeAssets, warnings);

  let remChart = null;
  if (chartRel) {
    try {
      const parsed = JSON.parse(byPath.get(chartRel).data.toString('utf8'));
      if (isRemChart(parsed)) {
        remChart = parsed;
        const remMeta = buildRemMeta(parsed, chartRel);
        for (const [key, value] of Object.entries(remMeta)) {
          if (meta[key] == null || meta[key] === '') meta[key] = value;
        }
      }
    } catch {
      // normalizePlayableChartBuffer reports malformed chart JSON below.
    }
  }
  if (!metaAsset && !remChart) {
    metaMissing = true;
    warnings.push('meta.json not found in zip; falling back to file-type detection');
    console.warn('[chartPack] meta.json missing in zip; chart/audio/cover resolved by type, meta_url will be null (backfill expected)');
  }

  const chartDir = chartRel ? path.posix.dirname(chartRel) : '';
  const referenceBaseDir = remChart && chartDir !== '.' ? chartDir : '';
  const unsafeRemAudio = !!remChart && hasAssetReference(meta.audio_file) && !normalizeAssetReference(meta.audio_file);
  const unsafeRemCover = !!remChart && hasAssetReference(meta.image_file) && !normalizeAssetReference(meta.image_file);
  if (unsafeRemAudio) warnings.push(`Ignored unsafe REM audio path: ${String(meta.audio_file)}`);
  if (unsafeRemCover) warnings.push(`Ignored unsafe REM cover path: ${String(meta.image_file)}`);

  let audioRel = meta.audio_file && !unsafeRemAudio
    ? resolveAssetPath(meta.audio_file, safeAssets, referenceBaseDir, 'audio') : null;
  let coverRel = meta.image_file && !unsafeRemCover
    ? resolveAssetPath(meta.image_file, safeAssets, referenceBaseDir, 'cover') : null;
  if (remChart && hasAssetReference(meta.audio_file) && !audioRel && !unsafeRemAudio) {
    throw new Error(`REM audio reference not found: ${String(meta.audio_file)}`);
  }
  if (remChart && hasAssetReference(meta.image_file) && !coverRel && !unsafeRemCover) {
    throw new Error(`REM cover reference not found: ${String(meta.image_file)}`);
  }

  if (!audioRel && !unsafeRemAudio) {
    audioRel = resolveAssetByType(/\.(mp3|ogg|wav|m4a)$/i, safeAssets, referenceBaseDir, 'audio', warnings);
  }
  if (!coverRel && !unsafeRemCover) {
    coverRel = resolveAssetByType(/\.(jpe?g|png|webp|gif)$/i, safeAssets, referenceBaseDir, 'cover', warnings);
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
  const knownPaths = safeAssets.map((a) => a.path);
  const referenced = collectExtraReferences(extra, knownPaths);
  if (remChart) {
    // Keep shaders.json, track textures, and other REM resources in the
    // manifest (all safe assets are uploaded) while marking chart references.
    for (const ref of collectExtraReferences(remChart, knownPaths)) referenced.add(ref);
  }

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
