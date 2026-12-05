import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// Isolate from .env.local so tests run deterministically offline using in-memory Redis & mocked Pool.
process.env.NODE_ENV = 'production';
process.env.JWT_SECRET = 'test-secret-for-performance-suite';
process.env.REDIS_URL = '';
process.env.POSTGRES_URL = 'postgresql://test:test@localhost:5432/milracle_test';
process.env.CACHE_GET_TIMEOUT_MS = '100';

const pgMod = await import('@vercel/postgres');
const queryLog = [];
let mockQueryImpl = async () => ({ rows: [], rowCount: 0 });

pgMod.VercelPool.prototype.query = async function (text, params = []) {
  queryLog.push({ text, params });
  return mockQueryImpl(text, params);
};

const { sql } = await import('../api/_utils/db.js');
const { default: cache } = await import('../api/_utils/cache.js');
const { default: localCache } = await import('../api/_utils/localCache.js');
const { default: scoresHandler } = await import('../api/v2/scores.js');
const { default: chartsHandler } = await import('../api/v2/charts.js');
const { default: userHandler } = await import('../api/v2/user.js');
const { default: rpHandler } = await import('../api/v2/resource_packs.js');
const { invalidateScoreCaches } = await import('../api/_utils/scoreCache.js');

function invoke(handler, { method = 'GET', url = '/', query = {}, headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { ...headers };
    req.query = { ...query };
    if (body !== undefined) req.body = body;

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.getHeader = (k) => res.headers[k.toLowerCase()];
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (payload) => { res.body = payload; res.emit('finish'); resolve({ status: res.statusCode, headers: res.headers, body: payload }); return res; };
    res.send = (payload) => { res.body = payload; res.emit('finish'); resolve({ status: res.statusCode, headers: res.headers, body: payload }); return res; };
    res.end = (payload) => { res.body = payload; res.emit('finish'); resolve({ status: res.statusCode, headers: res.headers, body: payload }); return res; };

    handler(req, res).catch(reject);
  });
}

function resetState() {
  queryLog.length = 0;
  localCache.clear();
}

test('db.sql tagged template compiles placeholders and routes through pooled sql.query', async () => {
  resetState();
  mockQueryImpl = async (text, params) => ({ rows: [{ text, params }], rowCount: 1 });
  const res = await sql`SELECT * FROM Scores WHERE user_id = ${42} AND chart_id = ${7}`;
  assert.equal(queryLog.length, 1);
  assert.equal(queryLog[0].text, 'SELECT * FROM Scores WHERE user_id = $1 AND chart_id = $2');
  assert.deepEqual(queryLog[0].params, [42, 7]);
  assert.equal(res.rows[0].params[0], 42);
});

test('scores?action=recent supports default & clamped pagination, caches across tiers, and sets Cache-Control', async () => {
  resetState();
  mockQueryImpl = async () => ({
    rows: [{ id: 1, score: 1000000, acc: '100.00', rank: 'M', reality: '13.50', achievement: 'AP', created_at: '2026-01-01', username: 'alice', chart_title: 'Test Chart' }],
  });

  // Default call (no page/limit) -> defaults to page=1, limit=50
  const r1 = await invoke(scoresHandler, { query: { action: 'recent' } });
  assert.equal(r1.status, 200);
  assert.equal(Array.isArray(r1.body.data), true);
  assert.equal(queryLog.length, 1);
  assert.deepEqual(queryLog[0].params, [50, 0]);
  assert.match(r1.headers['cache-control'], /public, max-age=15, stale-while-revalidate=60/);

  // Warm localCache hit -> 0 SQL queries
  const r2 = await invoke(scoresHandler, { query: { action: 'recent' } });
  assert.equal(r2.status, 200);
  assert.equal(queryLog.length, 1);

  // Explicit clamped pagination: page=-3, limit=9999 -> page=1, limit=100
  const r3 = await invoke(scoresHandler, { query: { action: 'recent', page: '-3', limit: '9999' } });
  assert.equal(r3.status, 200);
  assert.equal(queryLog.length, 2);
  assert.deepEqual(queryLog[1].params, [100, 0]);

  // Explicit page=2, limit=20 -> offset=20
  const r4 = await invoke(scoresHandler, { query: { action: 'recent', page: '2', limit: '20' } });
  assert.equal(r4.status, 200);
  assert.deepEqual(queryLog[2].params, [20, 20]);

  // Invalidating score caches clears paginated recent keys too
  await invalidateScoreCaches({ userId: 1, chartId: 2, includeRecent: true });
  const r5 = await invoke(scoresHandler, { query: { action: 'recent' } });
  assert.equal(r5.status, 200);
  assert.equal(queryLog.length, 4);
});

test('scores?action=user & leaderboard enforce default limits and preserve { data: [] } contract', async () => {
  resetState();
  mockQueryImpl = async () => ({
    rows: [{ id: 10, score: 980000, acc: '99.10', rank: 'SS', reality: '13.30', achievement: 'FC', created_at: '2026-01-01', chart_title: 'Song', cover_url: 'https://example.com/c.png', username: 'bob' }],
  });

  const u1 = await invoke(scoresHandler, { query: { action: 'user', user_id: '1' } });
  assert.equal(u1.status, 200);
  assert.equal(Array.isArray(u1.body.data), true);
  assert.deepEqual(queryLog[0].params, ['1', 50, 0]);

  const l1 = await invoke(scoresHandler, { query: { action: 'leaderboard', chartId: '5' } });
  assert.equal(l1.status, 200);
  assert.equal(Array.isArray(l1.body.data), true);
  assert.deepEqual(queryLog[1].params, ['5', 100, 0]);
});

test('scores?action=recent deduplicates concurrent cache-miss requests (singleflight)', async () => {
  resetState();
  await invalidateScoreCaches({ includeRecent: true });
  let dbCalls = 0;
  mockQueryImpl = async () => {
    dbCalls++;
    await new Promise((r) => setTimeout(r, 25));
    return { rows: [{ id: 1, score: 1000000, username: 'alice', chart_title: 'Song' }] };
  };

  const responses = await Promise.all(
    Array.from({ length: 8 }, () => invoke(scoresHandler, { query: { action: 'recent', page: '3', limit: '15' } }))
  );
  assert.equal(dbCalls, 1);
  for (const r of responses) {
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 1);
  }
});

test('charts?action=detail serves anonymous cache hits with 0 SQL queries', async () => {
  resetState();
  mockQueryImpl = async (text) => {
    if (text.includes('information_schema.tables')) return { rows: [{ exists: true }] };
    if (text.includes('FROM Charts c')) {
      return {
        rows: [{
          id: 2,
          title: 'Chart 2',
          status: 'approved',
          uploader_id: 1,
          assets_manifest: '["chart.json"]',
          live_like_count: 7,
        }],
      };
    }
    return { rows: [] };
  };

  const miss = await invoke(chartsHandler, { query: { action: 'detail', id: '2' } });
  assert.equal(miss.status, 200);
  assert.equal(miss.body.data.like_count, 7);
  assert.equal(miss.body.data.is_liked, false);
  assert.deepEqual(miss.body.data.assets_manifest, ['chart.json']);
  assert.match(miss.headers['cache-control'], /public, max-age=15/);
  const callsAfterMiss = queryLog.length;

  // Local hit -> 0 SQL
  const localHit = await invoke(chartsHandler, { query: { action: 'detail', id: '2' } });
  assert.equal(localHit.status, 200);
  assert.equal(queryLog.length, callsAfterMiss);

  // Redis hit (clear localCache) -> still 0 SQL!
  localCache.clear();
  const redisHit = await invoke(chartsHandler, { query: { action: 'detail', id: '2' } });
  assert.equal(redisHit.status, 200);
  assert.equal(redisHit.body.data.like_count, 7);
  assert.equal(queryLog.length, callsAfterMiss);
});

test('user?action=detail runs user + charts queries and caches cleanly without double Redis GET', async () => {
  resetState();
  mockQueryImpl = async (text) => {
    if (text.includes('FROM Users')) {
      return { rows: [{ id: 1, username: 'alice', avatar_url: null, bio: '', created_at: '2026-01-01', followers_count: 3, following_count: 2, is_following: false }] };
    }
    if (text.includes('FROM Charts')) {
      return { rows: [{ id: 10, title: 'My Chart', assets_manifest: '[]' }] };
    }
    return { rows: [] };
  };

  const r1 = await invoke(userHandler, { query: { action: 'detail', id: '1' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.data.username, 'alice');
  assert.equal(r1.body.data.charts.length, 1);
  assert.equal(queryLog.length, 2);
  assert.match(r1.headers['cache-control'], /public, max-age=15/);

  // Redis hit after clearing localCache -> 0 SQL
  localCache.clear();
  const r2 = await invoke(userHandler, { query: { action: 'detail', id: '1' } });
  assert.equal(r2.status, 200);
  assert.equal(queryLog.length, 2);
});

test('resource_packs?action=list populates localCache on Redis hit and preserves { data: { items, total } }', async () => {
  resetState();
  mockQueryImpl = async (text) => {
    if (text.includes('COUNT(*)')) return { rows: [{ count: '1' }] };
    return {
      rows: [{
        id: 1,
        name: 'Pack 1',
        description: 'desc',
        version: '1.0',
        author: 'alice',
        license: 'MIT',
        other_information: '',
        create_time: 1000,
        update_time: 1000,
        file_url: 'https://example.com/p.mrp',
        status: 'approved',
        download_count: 5,
        created_at: '2026-01-01',
      }],
    };
  };

  const r1 = await invoke(rpHandler, { query: { action: 'list' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.data.total, 1);
  assert.equal(r1.body.data.items.length, 1);
  assert.equal(r1.body.data.items[0].meta.name, 'Pack 1');
  assert.equal(queryLog.length, 2);

  // Clear localCache, keep memory Redis -> Redis hit should re-populate localCache!
  localCache.clear();
  const r2 = await invoke(rpHandler, { query: { action: 'list' } });
  assert.equal(r2.status, 200);
  assert.equal(queryLog.length, 2);

  // Verify localCache now has it
  const keysAfter = [];
  for (const k of localCache.map.keys()) keysAfter.push(k);
  assert.equal(keysAfter.some((k) => k.includes('resource_packs:list:')), true);
});

test('cache.get respects timeout and does not hang when slow', async () => {
  const result = await cache.get('nonexistent-key', { timeoutMs: 50 });
  assert.equal(result, null);
});
