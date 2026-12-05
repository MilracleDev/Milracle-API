// scripts/run-migrations.js
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { pathToFileURL } from 'url';
import { sql } from '../api/_utils/db.js';

dotenv.config();
const localEnvPath = path.resolve(process.cwd(), '.env.local');
if (fs.existsSync(localEnvPath)) {
  dotenv.config({ path: localEnvPath, override: true });
}

// Deploy-time safety gate: migrations must run only against the production DB.
// On Vercel, non-production builds (preview PR deployments, `vercel dev` /
// development) set VERCEL_ENV to "preview" or "development" — skip entirely so
// we never mutate the prod database from a preview build. Local CLI runs
// (`pnpm db:migrate`) have no VERCEL_ENV set and proceed normally.
if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production') {
  console.log('skip migrations for ' + process.env.VERCEL_ENV + ' build');
  process.exit(0);
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'scripts', 'migrations');

async function ensureMigrationsTable() {
  await sql`CREATE TABLE IF NOT EXISTS Migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`;
}

async function alreadyApplied(name) {
  const { rows } = await sql`SELECT 1 FROM Migrations WHERE name = ${name} LIMIT 1`;
  return rows.length > 0;
}

async function markApplied(name) {
  await sql`INSERT INTO Migrations (name) VALUES (${name})`;
}

async function run() {
  await ensureMigrationsTable();
  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.js'))
    .sort();

  for (const file of files) {
    const full = path.join(MIGRATIONS_DIR, file);
    if (await alreadyApplied(file)) {
      console.log('skip', file);
      continue;
    }
    console.log('apply', file);
    // dynamic import so migrations can be ESM modules exporting up()
    // On Windows we must convert absolute paths to file:// URLs (ERR_UNSUPPORTED_ESM_URL_SCHEME otherwise)
    const mod = await import(pathToFileURL(full).href);

    // Support two migration styles:
    // 1) export async function up(sql) { ... }
    // 2) export default async function handler(req, res) { ... } (old style)
    if (typeof mod.up === 'function') {
      try {
        await mod.up(sql);
        await markApplied(file);
        console.log('applied', file);
      } catch (err) {
        console.error('migration failed:', file, err);
        process.exit(1);
      }
    } else if (typeof mod.default === 'function') {
      // call default export with fake req/res and await completion
      try {
        let lastStatus = null;
        let lastObj = null;
        const fakeRes = {
          status: (code) => ({
            json: (obj) => {
              lastStatus = code; lastObj = obj; return obj;
            },
            send: (obj) => { lastStatus = code; lastObj = obj; return obj; }
          })
        };
        const maybePromise = mod.default({}, fakeRes);
        if (maybePromise && typeof maybePromise.then === 'function') await maybePromise;
        // If migration returned HTTP 2xx mark as applied, else throw
        if (lastStatus && lastStatus >= 200 && lastStatus < 300) {
          await markApplied(file);
          console.log('applied (handler)', file);
        } else {
          console.error('migration handler did not return success:', file, lastStatus, lastObj);
          process.exit(1);
        }
      } catch (err) {
        console.error('migration (handler) failed:', file, err);
        process.exit(1);
      }
    } else {
      throw new Error(`${file} does not export an up(sql) function or a default handler`);
    }
  }

  console.log('All migrations applied');
  process.exit(0);
}

run().catch(e => { console.error(e); process.exit(1); });
