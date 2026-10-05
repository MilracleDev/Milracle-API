#!/usr/bin/env node
import { sql } from '@vercel/postgres';

async function main() {
  try {
    await sql`DELETE FROM VerificationCodes WHERE expires_at <= NOW()`;
    await sql`DELETE FROM PasswordResetCodes WHERE expires_at <= NOW()`;
    console.log('Expired verification/password reset codes cleaned');
    process.exit(0);
  } catch (e) {
    console.error('Cleanup failed', e && e.message ? e.message : e);
    process.exit(1);
  }
}

main();
