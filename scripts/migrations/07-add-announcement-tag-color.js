import { fileURLToPath } from 'url';
import path from 'path';
import dotenv from 'dotenv';
// Load .env.local (if present) so running the script picks up local DB vars
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env.local') });
console.log('[migration] resolved env path:', path.resolve(__dirname, '../../.env.local'));

export default async function handler(req, res) {
  // Map common connection env vars: if POSTGRES_URL is not set, fall back to common candidates
  if (!process.env.POSTGRES_URL) {
    const candidates = [process.env.DATABASE_URL, process.env.POSTGRES_URL_UNPOOLED, process.env.POSTGRES_URL_NO_SSL, process.env.POSTGRES_URL].filter(Boolean);
    if (candidates.length > 0) process.env.POSTGRES_URL = candidates[0];
  }
  // Debugging: print if connection was found (do not print full secret)
  if (!process.env.POSTGRES_URL) console.warn('[migration] No POSTGRES_URL found in env');
  else console.log('[migration] POSTGRES_URL present');
  // Ensure the @vercel/postgres client reads env after dotenv
  const { sql } = await import('@vercel/postgres');
  try {
    await sql`
      ALTER TABLE Announcements
      ADD COLUMN IF NOT EXISTS tag_color VARCHAR(50);
    `;
    return res.status(200).json({ message: 'Migration successful' });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}

// If the file is executed directly with `node <file>`, execute the handler and print outputs.
// This makes it easy to run migration scripts directly in local environment.
const mainScript = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (mainScript && path.resolve(__filename) === mainScript) {
  (async () => {
    try {
      const fakeReq = {};
      let lastStatus = null;
      let lastObj = null;
      const fakeRes = {
        status: (code) => ({
          json: (obj) => {
            lastStatus = code;
            lastObj = obj;
            console.log('STATUS', code, obj);
          },
          send: (obj) => {
            lastStatus = 200;
            lastObj = obj;
            console.log('SEND', obj);
          }
        }),
      };
      await handler(fakeReq, fakeRes);
      if (lastStatus && lastStatus >= 200 && lastStatus < 300) {
        console.log('Migration finished successfully');
        process.exit(0);
      } else {
        console.error('Migration error detected, status:', lastStatus, lastObj);
        process.exit(1);
      }
    } catch (err) {
      console.error('Migration failed:', err);
      process.exit(1);
    }
  })();
}
