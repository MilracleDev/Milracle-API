#!/usr/bin/env node
import redis from '../api/_utils/redis.js';

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(idx, 0), sorted.length - 1)];
}

async function main() {
  const N = process.env.REDIS_PROBES ? parseInt(process.env.REDIS_PROBES, 10) : 100;
  const pingTimes = [];
  const getTimes = [];
  const key = redis.key('probe:latency:test');

  // ensure the key exists to avoid miss overhead
  try { await redis.set(key, '1', 'EX', 30); } catch { /* best-effort: ignore */ }

  for (let i = 0; i < N; i++) {
    try {
      const s1 = Date.now();
      await redis.ping();
      const d1 = Date.now() - s1;
      pingTimes.push(d1);
    } catch {
      pingTimes.push(Number.MAX_SAFE_INTEGER);
    }

    try {
      const s2 = Date.now();
      await redis.get(key);
      const d2 = Date.now() - s2;
      getTimes.push(d2);
    } catch {
      getTimes.push(Number.MAX_SAFE_INTEGER);
    }

    // small sleep to avoid saturating any single connection too quickly
    await new Promise(r => setTimeout(r, 10));
  }

  const pingSorted = [...pingTimes].sort((a,b)=>a-b);
  const getSorted = [...getTimes].sort((a,b)=>a-b);

  const summary = {
    probes: N,
    ping: {
      avg: Math.round(pingTimes.reduce((a,b)=>a+b,0)/pingTimes.length),
      p50: pct(pingSorted, 50),
      p95: pct(pingSorted, 95),
      p99: pct(pingSorted, 99),
      max: Math.max(...pingTimes),
    },
    get: {
      avg: Math.round(getTimes.reduce((a,b)=>a+b,0)/getTimes.length),
      p50: pct(getSorted, 50),
      p95: pct(getSorted, 95),
      p99: pct(getSorted, 99),
      max: Math.max(...getTimes),
    }
  };

  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

main().catch(e=>{ console.error('error', e && e.stack ? e.stack : e); process.exit(1); });
