// scripts/migrations/29-backfill-legacy-charts.js
//
// One-off data backfill for the legacy Charts rows created before the chart
// package overhaul (migration 28 added meta_url/extra_url/assets_manifest and
// made file_url nullable). For each legacy row we perform two independent,
// individually idempotent fixes:
//
//   (a) meta backfill — only when Charts.meta_url is empty: rebuild a meta.json
//       from the chart.json's inline `meta` + the row's file URLs, upload it to
//       the FIXED recovered key charts/recovered/{id}/meta.json, and point
//       meta_url at the rewritten public URL. extra_url is intentionally left
//       untouched.
//   (b) history slim — only when normalizePlayableChartBuffer reports
//       changed=true (i.e. editor.history was a non-empty array): overwrite the
//       SAME R2 object the row's chart_url points at, with editor.history cleared
//       (the editor shell is preserved).
//
// The two actions are decided independently per row. A row that needs neither
// touches nothing. Any per-row / per-upload failure is collected and re-thrown
// at the end so up() rejects -> run-migrations does NOT record the migration as
// applied -> the next production deploy retries from scratch (safe, because
// both actions write to fixed keys and are idempotent: once meta_url is set we
// skip (a), and once history is empty normalize returns changed:false).
//
// Local verification: run with MIGRATION_DRY_RUN=1 to print the planned actions
// without performing any putObject / UPDATE.
import {
  buildMetaJsonFromChart,
  recoveredMetaKey,
  normalizePlayableChartBuffer,
  contentTypeFor,
} from '../../api/_utils/chartPack.js';
import * as r2 from '../../api/_utils/r2.js';

// Dependency-injection seam for unit tests: tests overwrite these fields
// (e.g. replace putObject with a recording stub, or point publicDomain at a
// fake host) instead of hitting the real R2. In production these default to the
// real R2 client + URL rewriter.
export const transport = {
  putObject: r2.putObject,
  rewritePublicUrl: r2.rewritePublicUrl,
  bucket: r2.R2_BUCKET_NAME,
  publicDomain: r2.R2_PUBLIC_DOMAIN,
};

// Turn a public object URL back into its bare R2 key: strip scheme/host,
// query/hash and leading slashes. Tolerates R2_PUBLIC_DOMAIN, a
// FILE_CDN_DOMAIN alias, or the legacy file.starsriverorg.cn / file.xhsr.org.cn
// hosts (any host is stripped generically).
export function r2KeyFromPublicUrl(url) {
  if (!url || typeof url !== 'string') return null;
  let s = url.trim();
  if (!s) return null;
  s = s.split('#')[0].split('?')[0];
  s = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, ''); // scheme
  s = s.replace(/^\/\//, ''); // protocol-relative
  const slash = s.indexOf('/');
  if (slash >= 0) s = s.slice(slash + 1); // drop host[:port]
  s = s.replace(/^\/+/, '');
  return s || null;
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res || !res.ok) {
    throw new Error(`fetch ${url} failed: HTTP ${res ? res.status : 'no response'}`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function up(sql) {
  const dry = process.env.MIGRATION_DRY_RUN === '1';
  const failures = [];
  const planned = [];

  const { rows } = await sql`SELECT id, chart_url, audio_url, cover_url, meta_url FROM Charts`;

  for (const row of rows) {
    const id = row.id;
    try {
      if (!row.chart_url) {
        if (row.meta_url == null || row.meta_url === '') {
          failures.push(`row id=${id}: no chart_url and no meta_url; cannot backfill`);
        }
        continue;
      }

      const buffer = await fetchBuffer(row.chart_url);
      const parsed = JSON.parse(buffer.toString('utf8'));

      // (a) meta backfill — only when meta_url is empty.
      const needMeta = row.meta_url == null || row.meta_url === '';
      let metaKey = null;
      if (needMeta) {
        metaKey = recoveredMetaKey(id);
        const metaObj = buildMetaJsonFromChart(parsed, row);
        const body = Buffer.from(JSON.stringify(metaObj), 'utf8');
        if (dry) {
          planned.push(`[dry] PUT meta   id=${id} -> ${metaKey} (${body.length}B)`);
        } else {
          await transport.putObject({
            Bucket: transport.bucket,
            Key: metaKey,
            Body: body,
            ContentType: contentTypeFor('meta.json'),
          });
        }
      }

      // (b) history slim — only when normalization actually changes the buffer.
      const slim = normalizePlayableChartBuffer(buffer);
      if (slim.changed) {
        const chartKey = r2KeyFromPublicUrl(row.chart_url);
        if (!chartKey) {
          throw new Error(`row id=${id}: cannot derive R2 key from chart_url=${row.chart_url}`);
        }
        if (dry) {
          planned.push(`[dry] PUT chart  id=${id} -> ${chartKey} (${slim.before}B -> ${slim.after}B)`);
        } else {
          await transport.putObject({
            Bucket: transport.bucket,
            Key: chartKey,
            Body: slim.buffer,
            ContentType: contentTypeFor(chartKey),
          });
        }
      }

      // DB write only for rows that uploaded a meta object.
      if (metaKey) {
        const metaPublicUrl = transport.rewritePublicUrl(`${transport.publicDomain}/${metaKey}`);
        if (dry) {
          planned.push(`[dry] UPDATE meta_url id=${id} = ${metaPublicUrl}`);
        } else {
          await sql`UPDATE Charts SET meta_url = ${metaPublicUrl} WHERE id = ${id}`;
        }
      }
    } catch (err) {
      failures.push(`row id=${id}: ${err && err.message ? err.message : err}`);
    }
  }

  for (const line of planned) console.log(line);

  if (failures.length) {
    throw new Error(
      `migration 29 finished with ${failures.length} failure(s):\n - ${failures.join('\n - ')}`,
    );
  }
  console.log(
    `migration 29 ok: scanned ${rows.length} row(s)${dry ? ' (dry-run, no writes)' : ''}`,
  );
}
