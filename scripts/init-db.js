import { fileURLToPath } from 'url';
import path from 'path';
import dotenv from 'dotenv';
import createTables from './create-tables.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

async function run() {
  try {
    console.log('Running create-tables script...');
    // Call the exported handler from create-tables.js and provide a fake res
    await createTables({}, {
      status: (s) => ({ json: (obj) => console.log('create-tables result', s, obj) })
    });
    console.log('create-tables completed');
  } catch (e) {
    console.error('Failed to run create-tables:', e);
  }
}

run();
