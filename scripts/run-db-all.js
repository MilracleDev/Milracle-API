// Importing the modules will execute their side-effect run() methods.
// We import dynamically below to ensure they run sequentially.
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });

async function runAll() {
  try {
    console.log('Running DB initialization (create tables)...');
    // init-db invokes run() on import
    await import('./init-db.js');

    console.log('Running additional migrations...');
    // run-migrate-roles-status will run via import side-effects
    await import('./run-migrations.js');

    console.log('All DB tasks completed');
  } catch (e) {
    console.error('Error running DB tasks:', e);
    process.exit(1);
  }
}

runAll();
