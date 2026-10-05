import fs from 'fs';
import path from 'path';
import Redis from 'ioredis';
import { fileURLToPath } from 'url';

function loadEnv(envPath) {
  const txt = fs.readFileSync(envPath, 'utf8');
  const lines = txt.split(/\r?\n/);
  const env = {};
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const idx = t.indexOf('=');
    if (idx === -1) continue;
    let key = t.slice(0, idx).trim();
    let val = t.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

(async () => {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const repoRoot = path.resolve(path.dirname(__filename), '..');
    const envPath = path.join(repoRoot, '.env.local');
    if (!fs.existsSync(envPath)) {
      console.error('.env.local not found at', envPath);
      process.exit(2);
    }
    const env = loadEnv(envPath);
    const redisUrl = env.REDIS_URL;
    if (!redisUrl) {
      console.error('REDIS_URL not found in .env.local');
      process.exit(2);
    }
    console.log('Using REDIS_URL:', redisUrl.replace(/(:\/\/[^:]+:)[^@]+@/, '$1****@'));
    const redis = new Redis(redisUrl);
    // simple ping + set/get
    const pong = await redis.ping();
    console.log('PING ->', pong);
    await redis.set('milracle:test_conn', 'ok', 'EX', 10);
    const v = await redis.get('milracle:test_conn');
    console.log('SET/GET ->', v);
    await redis.del('milracle:test_conn');
    await redis.quit();
    console.log('Redis connection test succeeded');
    process.exit(0);
  } catch (e) {
    console.error('Redis connection test failed:', e && e.message ? e.message : e);
    process.exit(3);
  }
})();
