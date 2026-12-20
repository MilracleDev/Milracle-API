import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// Strictly isolate from .env.local so room tests run deterministically offline.
process.env.NODE_ENV = 'production';
process.env.REDIS_URL = '';
process.env.POSTGRES_URL = 'postgresql://test:test@localhost:5432/milracle_test';

await import('../api/_utils/redis.js');
const pgMod = await import('@vercel/postgres');
let mockQueryImpl = async () => ({ rows: [], rowCount: 0 });
pgMod.VercelPool.prototype.query = async function (text, params = []) {
  return mockQueryImpl(text, params);
};

const { JWT_SECRET } = await import('../api/_utils/config.js');
process.env.NODE_ENV = 'production';
process.env.POSTGRES_URL = 'postgresql://test:test@localhost:5432/milracle_test';

// Exercise the actual Vercel rewrite target (api/v2/scores.js with __route=rooms)
const { default: scoresEntryHandler } = await import('../api/v2/scores.js');
const jwt = (await import('jsonwebtoken')).default;

const secret = JWT_SECRET || 'fallback-room-test-secret';
const tokenFor = (id, username) => jwt.sign({ id, username, role: 'user' }, secret);

function invoke({ method = 'POST', query = {}, token = null, body = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = '/api/v2/scores?__route=rooms';
    req.headers = token ? { authorization: `Bearer ${token}` } : {};
    req.query = { __route: 'rooms', ...query };
    req.body = body;

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.getHeader = (k) => res.headers[k.toLowerCase()];
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (payload) => { res.body = payload; res.emit('finish'); resolve({ status: res.statusCode, headers: res.headers, body: payload }); return res; };
    res.send = (payload) => { res.body = payload; res.emit('finish'); resolve({ status: res.statusCode, headers: res.headers, body: payload }); return res; };
    res.end = (payload) => { res.body = payload; res.emit('finish'); resolve({ status: res.statusCode, headers: res.headers, body: payload }); return res; };

    scoresEntryHandler(req, res).catch(reject);
  });
}

test('full multiplayer 6-digit invite room lifecycle (community chart only)', async () => {
  mockQueryImpl = async (text, params) => {
    if (text.includes('FROM Users WHERE id')) {
      const uid = Number(params[0]);
      return {
        rows: [{
          id: uid,
          username: uid === 1 ? 'HostAlice' : 'GuestBob',
          avatar_url: `/avatars/${uid}.png`,
          status: 'active',
        }],
      };
    }
    if (text.includes('FROM Charts')) {
      const cid = Number(params[0]);
      if (cid === 101) {
        return {
          rows: [{
            id: 101,
            title: 'Lament Rain',
            artist: 'ComposerX',
            charter: 'CharterY',
            difficulty: 'Cloudburst',
            level_display: 'Cloudburst 12',
            level_value: 12,
            cover_url: 'https://cdn.example.com/101.png',
          }],
        };
      }
      return { rows: [] };
    }
    return { rows: [] };
  };

  const t1 = tokenFor(1, 'HostAlice');
  const t2 = tokenFor(2, 'GuestBob');

  // Unauthenticated request rejected
  const rUnauth = await invoke({ query: { action: 'create' } });
  assert.equal(rUnauth.status, 401);

  // 1. Host creates room
  const rCreate = await invoke({ query: { action: 'create' }, token: t1, body: { max_players: 4 } });
  assert.equal(rCreate.status, 201);
  const code = rCreate.body.room.code;
  assert.match(code, /^\d{6}$/);
  assert.equal(rCreate.body.room.host_user_id, 1);
  assert.equal(rCreate.body.room.players.length, 1);

  // 2. Guest joins via 6-digit code
  const rJoin = await invoke({ query: { action: 'join' }, token: t2, body: { code } });
  assert.equal(rJoin.status, 200);
  assert.equal(rJoin.body.room.players.length, 2);

  // 3. Non-host cannot pick chart; nonexistent chart ID rejected (community charts only)
  const rPickGuest = await invoke({ query: { action: 'pick-chart' }, token: t2, body: { code, chart_id: 101 } });
  assert.equal(rPickGuest.status, 403);

  const rPickMissing = await invoke({ query: { action: 'pick-chart' }, token: t1, body: { code, chart_id: 999999 } });
  assert.equal(rPickMissing.status, 404);

  // 4. Host picks community chart #101
  const rPick = await invoke({ query: { action: 'pick-chart' }, token: t1, body: { code, chart_id: 101 } });
  assert.equal(rPick.status, 200);
  assert.equal(rPick.body.room.chart.id, 101);
  assert.equal(rPick.body.room.chart.title, 'Lament Rain');

  // 5. Start blocked until guest is ready
  const rStartBlocked = await invoke({ query: { action: 'start' }, token: t1, body: { code } });
  assert.equal(rStartBlocked.status, 409);
  assert.equal(rStartBlocked.body.code, 'players_not_ready');

  // 6. Guest marks ready, host starts match with synchronized start_at_ms
  const rReady = await invoke({ query: { action: 'ready' }, token: t2, body: { code, ready: true } });
  assert.equal(rReady.status, 200);
  assert.equal(rReady.body.room.players.find((p) => p.user_id === 2).ready, true);

  const rStart = await invoke({ query: { action: 'start' }, token: t1, body: { code, countdown_ms: 4000 } });
  assert.equal(rStart.status, 200);
  assert.equal(rStart.body.room.status, 'countdown');
  assert.equal(rStart.body.room.round_id, 1);
  assert.ok(rStart.body.room.start_at_ms > rStart.body.room.server_time_ms);

  // 7. Both players submit settlement scores -> room transitions to finished with standings
  const rFin1 = await invoke({
    query: { action: 'finish' },
    token: t1,
    body: { code, round_id: 1, score: 985000, acc: 0.9912, grade: 'M', max_combo: 512, exact: 480, perfect: 32 },
  });
  assert.equal(rFin1.status, 200);
  assert.notEqual(rFin1.body.room.status, 'finished'); // waiting for player 2

  const rFin2 = await invoke({
    query: { action: 'finish' },
    token: t2,
    body: { code, round_id: 1, score: 1002000, acc: 1.0, grade: 'R', max_combo: 512, exact: 512, perfect: 0 },
  });
  assert.equal(rFin2.status, 200);
  assert.equal(rFin2.body.room.status, 'finished');
  assert.equal(rFin2.body.room.standings[0].user_id, 2);
  assert.equal(rFin2.body.room.standings[0].score, 1002000);
  assert.equal(rFin2.body.room.standings[1].user_id, 1);

  // 8. Host resets back to lobby
  const rReset = await invoke({ query: { action: 'reset' }, token: t1, body: { code } });
  assert.equal(rReset.status, 200);
  assert.equal(rReset.body.room.status, 'lobby');
  assert.equal(rReset.body.room.players.every((p) => p.ready === false), true);

  // 9. Host leaves -> host auto-transfers to GuestBob
  const rLeaveHost = await invoke({ query: { action: 'leave' }, token: t1, body: { code } });
  assert.equal(rLeaveHost.status, 200);
  assert.equal(rLeaveHost.body.room.host_user_id, 2);
  assert.equal(rLeaveHost.body.room.players.length, 1);

  // 10. Last player leaves -> room deleted
  const rLeaveLast = await invoke({ query: { action: 'leave' }, token: t2, body: { code } });
  assert.equal(rLeaveLast.status, 200);
  assert.equal(rLeaveLast.body.room, null);

  const rGone = await invoke({ method: 'GET', query: { action: 'state', code }, token: t2 });
  assert.equal(rGone.status, 404);
});
