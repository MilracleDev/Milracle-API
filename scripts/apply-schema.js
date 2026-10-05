import { sql } from '@vercel/postgres';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

(async () => {
  try {
    console.log('Applying schema changes (creating missing tables)...');

    await sql`CREATE TABLE IF NOT EXISTS VerificationCodes (
      email VARCHAR(255) PRIMARY KEY,
      code VARCHAR(16) NOT NULL,
      expires_at TIMESTAMP NOT NULL
    );`;
    console.log('VerificationCodes ensured.');

    await sql`CREATE TABLE IF NOT EXISTS PasswordResetCodes (
      email VARCHAR(255) PRIMARY KEY,
      code VARCHAR(16) NOT NULL,
      expires_at TIMESTAMP NOT NULL
    );`;
    console.log('PasswordResetCodes ensured.');

    await sql`CREATE TABLE IF NOT EXISTS Follows (
      follower_id INTEGER REFERENCES Users(id),
      following_id INTEGER REFERENCES Users(id),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (follower_id, following_id)
    );`;
    console.log('Follows ensured.');

    await sql`ALTER TABLE Charts ADD COLUMN IF NOT EXISTS chart_url TEXT;`;
    console.log('Charts.chart_url ensured.');

    console.log('Schema apply complete.');
    process.exit(0);
  } catch (e) {
    console.error('Schema apply failed:', e);
    process.exit(1);
  }
})();
