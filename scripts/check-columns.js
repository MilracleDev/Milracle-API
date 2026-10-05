import { sql } from '@vercel/postgres';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

async function check() {
  try {
    const usersCols = await sql`SELECT column_name FROM information_schema.columns WHERE table_name='users'`;
    const users = usersCols.rows.map(r => r.column_name);
    console.log('Users columns:', users.join(', '));

    const chartsCols = await sql`SELECT column_name FROM information_schema.columns WHERE table_name='charts'`;
    const charts = chartsCols.rows.map(r => r.column_name);
    console.log('Charts columns:', charts.join(', '));

    const checks = [];
    checks.push({ column: 'Users.role', ok: users.includes('role') });
    checks.push({ column: 'Users.status', ok: users.includes('status') });
    checks.push({ column: 'Charts.status', ok: charts.includes('status') });

    console.log('Column checks:');
    for (const c of checks) {
      console.log(`  - ${c.column}: ${c.ok ? 'OK' : 'MISSING'}`);
    }
    process.exit(0);
  } catch (e) {
    console.error('DB check failed:', e.message || e);
    process.exit(1);
  }
}

check();
