// One-off backfill: fill Replays.file_hash for rows written before migration
// 27 introduced that column.
//
// The hash is a SHA-512 of the record file that file_url serves, so it cannot
// be derived from the database alone — each object has to be read back from R2.
//
// Usage:
//   node scripts/backfill-record-file-hash.mjs            # write
//   node scripts/backfill-record-file-hash.mjs --dry-run  # report only
//
// Safe to re-run: rows that already have a file_hash are never touched, and a
// failure on one row never aborts the rest (the exit code reports the count).

import crypto from 'crypto';
import { sql } from '@vercel/postgres';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import dotenv from 'dotenv';
import { r2, R2_BUCKET_NAME } from '../api/_utils/r2.js';
import { decryptRecordIfNeeded } from '../api/_utils/milracleCrypto.js';

dotenv.config();

const DRY_RUN = process.argv.includes('--dry-run');

function keyFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const i = url.indexOf('/records/');
  return i === -1 ? null : url.substring(i + 1);
}

async function downloadObject(key) {
  const result = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
  return Buffer.from(await result.Body.transformToByteArray());
}

// Mirrors GET /records?action=download: an object that is still in the
// client-encrypted format is decrypted with the local RSA private key and
// rewritten in plaintext, so the hash always matches what file_url serves.
async function loadPlaintext(key) {
  const stored = await downloadObject(key);
  const { data, decrypted } = decryptRecordIfNeeded(stored);
  if (decrypted && !DRY_RUN) {
    const { putObject } = await import('../api/_utils/r2.js');
    await putObject({ Bucket: R2_BUCKET_NAME, Key: key, Body: data, ContentType: 'application/octet-stream' });
  }
  return { data, decrypted };
}

async function main() {
  if (!process.env.POSTGRES_URL && !process.env.DATABASE_URL) {
    throw new Error('No Postgres connection configured (POSTGRES_URL / DATABASE_URL) — check your .env');
  }
  if (!R2_BUCKET_NAME) {
    throw new Error('R2_BUCKET_NAME is not configured — check your .env');
  }

  // Migration 27 has to be applied first, otherwise file_hash cannot be written.
  // Unquoted identifiers are folded to lower case, so match case-insensitively.
  const { rows: columns } = await sql`
    SELECT 1 FROM information_schema.columns
    WHERE LOWER(table_name) = 'replays' AND LOWER(column_name) = 'file_hash'
  `;
  if (columns.length === 0) {
    throw new Error("Replays.file_hash does not exist yet — run `npm run db:migrate` (migration 27) first");
  }

  // Collect the whole backlog first: rows drop out of the pending set as they
  // are updated, so OFFSET-based paging would skip records.
  const { rows: pending } = await sql.query(
    `SELECT id, record_url
     FROM Replays
     WHERE record_url IS NOT NULL AND (file_hash IS NULL OR file_hash = '')
     ORDER BY id`
  );

  console.log(`${DRY_RUN ? '[dry-run] ' : ''}backfilling file_hash for ${pending.length} record(s)`);

  let updated = 0;
  let rewritten = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of pending) {
    const key = keyFromUrl(row.record_url);
    if (!key) {
      console.warn(`id=${row.id}: cannot derive an R2 key from ${row.record_url} — skipped`);
      skipped++;
      continue;
    }

    try {
      const { data, decrypted } = await loadPlaintext(key);
      const hash = crypto.createHash('sha512').update(data).digest('hex');

      if (!DRY_RUN) {
        await sql`UPDATE Replays SET file_hash = ${hash} WHERE id = ${row.id}`;
      }
      if (decrypted) rewritten++;
      updated++;
      console.log(`id=${row.id}: ${hash.slice(0, 16)}… (${data.length} bytes${decrypted ? ', decrypted' : ''})`);
    } catch (e) {
      failed++;
      console.error(`id=${row.id}: failed — ${e && e.message ? e.message : e}`);
    }
  }

  console.log(
    `${DRY_RUN ? '[dry-run] ' : ''}done. updated=${updated} rewritten-to-plaintext=${rewritten} skipped=${skipped} failed=${failed}`
  );

  if (failed > 0) {
    console.error(`${failed} record(s) failed; re-run the script to retry the remaining ones`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
