// scripts/migrations/38-normalize-user-emails.js
// Idempotent cleanup migration: normalizes legacy user emails containing
// leading/trailing whitespace or uppercase letters to LOWER(TRIM(email)),
// skipping any row that would collide with an already-normalized email,
// and adds a functional index on LOWER(TRIM(email)) for fast auth lookups.

export async function up(sql) {
  // 1. Safely normalize Users.email where non-conflicting
  const { rows: dirtyUsers } = await sql`
    SELECT id, email, LOWER(TRIM(email)) AS normalized
    FROM Users
    WHERE email IS NOT NULL AND email <> LOWER(TRIM(email))
    ORDER BY id ASC
  `;

  let updatedCount = 0;
  let skippedCount = 0;

  for (const row of dirtyUsers) {
    if (!row.normalized) {
      skippedCount++;
      continue;
    }
    const { rows: conflict } = await sql`
      SELECT id FROM Users
      WHERE LOWER(TRIM(email)) = ${row.normalized} AND id <> ${row.id}
      LIMIT 1
    `;
    if (conflict.length > 0) {
      console.warn(
        `[38-normalize-user-emails] skipping user id=${row.id} due to normalized email collision with user id=${conflict[0].id}`
      );
      skippedCount++;
      continue;
    }
    await sql`UPDATE Users SET email = ${row.normalized} WHERE id = ${row.id}`;
    updatedCount++;
  }

  // 2. Clean up stale/non-normalized rows in transient verification tables (best-effort)
  const transientTables = ['VerificationCodes', 'PasswordResetCodes', 'EmailChangeCodes'];
  for (const table of transientTables) {
    try {
      await sql.query(`DELETE FROM ${table} WHERE expires_at <= NOW()`);
    } catch { /* table may not exist in older schemas */ }
  }

  // 3. Add functional index to speed up LOWER(TRIM(email)) lookups in auth/user endpoints
  await sql`
    CREATE INDEX IF NOT EXISTS idx_users_email_lower_trim
    ON Users (LOWER(TRIM(email)))
  `;

  console.log(
    `[38-normalize-user-emails] normalized=${updatedCount}, skipped_collisions=${skippedCount}`
  );
}
