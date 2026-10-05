// One-off data migration: rewrite existing Replays records in R2 from the
// client-encrypted format to plaintext, so the new file_url (no RSA private
// key on the client) works for historical replays too.
//
// This runs automatically via `npm run db:migrate` (the migration system
// records it in the Migrations table, so it only executes once). New uploads
// are already stored plaintext by the API.
//
// Safe: records that are already plaintext are detected (decryption fails)
// and skipped without being overwritten — no data is ever destroyed.

import { r2, putObject, R2_BUCKET_NAME } from '../../api/_utils/r2.js';
import { decryptRecord } from '../../api/_utils/milracleCrypto.js';
import { GetObjectCommand } from '@aws-sdk/client-s3';

function keyFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const i = url.indexOf('/replays/');
  if (i === -1) return null;
  return url.substring(i + 1); // keep "replays/..."
}

async function downloadObject(key) {
  const res = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
  return Buffer.from(await res.Body.transformToByteArray());
}

export async function up(sql) {
  const { rows } = await sql`SELECT id, record_url FROM Replays WHERE record_url IS NOT NULL`;
  console.log(`[26] inspecting ${rows.length} replay record(s) for plaintext rewrite`);

  let plaintext = 0;
  let rewritten = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    const key = keyFromUrl(row.record_url);
    if (!key) {
      console.warn(`[26] id=${row.id}: cannot derive R2 key from ${row.record_url} — skipped`);
      skipped++;
      continue;
    }

    let encrypted;
    try {
      encrypted = await downloadObject(key);
    } catch (e) {
      console.error(`[26] id=${row.id}: download failed: ${e.message} — skipped`);
      failed++;
      continue;
    }

    let plaintextData;
    try {
      plaintextData = decryptRecord(encrypted);
    } catch {
      // Already plaintext (or corrupt). We only rewrite on successful decrypt,
      // so we never destroy data.
      plaintext++;
      continue;
    }

    try {
      await putObject({
        Bucket: R2_BUCKET_NAME,
        Key: key,
        Body: plaintextData,
        ContentType: 'application/octet-stream',
      });
      rewritten++;
      console.log(`[26] id=${row.id}: decrypted + rewritten (${plaintextData.length} bytes)`);
    } catch (e) {
      console.error(`[26] id=${row.id}: rewrite failed: ${e.message}`);
      failed++;
    }
  }

  console.log(`[26] done. already-plaintext=${plaintext} rewritten=${rewritten} skipped=${skipped} failed=${failed}`);
  if (failed > 0) {
    throw new Error(`[26] ${failed} replay(s) failed to rewrite; aborting migration to allow retry`);
  }
}
