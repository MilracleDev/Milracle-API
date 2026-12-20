/* eslint-env node */
import crypto from 'crypto';
import { sql } from '../_utils/db.js';
import redis from '../_utils/redis.js';
import { verifyToken } from '../_utils/auth.js';
import { applyCors } from '../_utils/http.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import { attachTiming } from '../_utils/timing.js';

// Multiplayer Room API: /api/v2/rooms?action=create|join|state|leave|pick-chart|ready|start|finish|reset|kick
// - 6-digit numeric invite codes stored in Redis (2h TTL)
// - Community charts only (verified against Postgres `Charts` table)
// - Synchronized countdown launch + post-song settlement leaderboard

const ROOM_TTL_SECONDS = 7200; // 2 hours
const MAX_PLAYERS_CAP = 8;
const DEFAULT_MAX_PLAYERS = 8;
const STALE_LOBBY_MS = 60_000;        // 60s in lobby / finished
const STALE_PLAYING_MS = 10 * 60_000; // 10m during countdown / active gameplay (clients don't poll mid-song)
const DEFAULT_COUNTDOWN_MS = 5000;
const LOCK_TTL_MS = 3000;
const LOCK_RETRY_MAX = 10;
const LOCK_RETRY_DELAY_MS = 25;

const ROOM_CODE_RE = /^\d{6}$/;

function roomKey(code) {
  return redis.key(`mp:room:${code}`);
}

function lockKey(code) {
  return redis.key(`mp:room_lock:${code}`);
}

async function parseJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (req.method === 'GET' || req.method === 'HEAD') {
    req.body = {};
    return req.body;
  }
  let body = '';
  try {
    for await (const chunk of req) {
      body += chunk.toString();
    }
  } catch { /* ignore */ }
  try {
    req.body = body ? JSON.parse(body) : {};
  } catch {
    req.body = {};
  }
  return req.body;
}

function normalizeRoomCode(raw) {
  const s = String(raw ?? '').trim();
  return ROOM_CODE_RE.test(s) ? s : null;
}

function generateRoomCode() {
  return String(crypto.randomInt(100000, 1000000));
}

async function withRoomLock(code, fn) {
  const key = lockKey(code);
  const token = crypto.randomBytes(8).toString('hex');
  let acquired = false;
  for (let i = 0; i < LOCK_RETRY_MAX; i++) {
    try {
      const ok = await redis.set(key, token, 'PX', LOCK_TTL_MS, 'NX');
      if (ok) {
        acquired = true;
        break;
      }
    } catch {
      // Redis lock fallback: allow execution if Redis lock command errors
      break;
    }
    await new Promise((r) => setTimeout(r, LOCK_RETRY_DELAY_MS));
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        const cur = await redis.get(key);
        if (cur === token) await redis.del(key);
      } catch { /* best-effort unlock */ }
    }
  }
}

async function loadRoom(code) {
  const raw = await redis.get(roomKey(code));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveRoom(room) {
  room.updated_at_ms = Date.now();
  await redis.set(roomKey(room.code), JSON.stringify(room), 'EX', ROOM_TTL_SECONDS);
}

async function deleteRoom(code) {
  await redis.del(roomKey(code));
}

async function fetchUserProfile(userId, fallbackUsername) {
  try {
    const { rows } = await sql`
      SELECT id, username, avatar_url, status FROM Users WHERE id = ${userId} LIMIT 1
    `;
    if (rows.length > 0) {
      const row = { ...rows[0] };
      rewriteUrlsInObject(row);
      return {
        user_id: Number(row.id),
        username: String(row.username || fallbackUsername || `Player#${userId}`),
        avatar_url: String(row.avatar_url || ''),
        status: row.status,
      };
    }
  } catch (e) {
    console.warn('[rooms] fetchUserProfile fallback:', e && e.message ? e.message : e);
  }
  return {
    user_id: Number(userId),
    username: String(fallbackUsername || `Player#${userId}`),
    avatar_url: '',
    status: 'active',
  };
}

function makePlayerEntry(profile, isHost, nowMs) {
  return {
    user_id: Number(profile.user_id),
    username: profile.username,
    avatar_url: profile.avatar_url || '',
    is_host: Boolean(isHost),
    ready: false,
    state: 'lobby',
    score: 0,
    acc: 0,
    grade: '',
    max_combo: 0,
    exact: 0,
    perfect: 0,
    great: 0,
    good: 0,
    bad: 0,
    miss: 0,
    finished_at_ms: 0,
    last_seen_ms: nowMs,
  };
}

function resetPlayerMatchState(p) {
  p.ready = false;
  p.state = 'lobby';
  p.score = 0;
  p.acc = 0;
  p.grade = '';
  p.max_combo = 0;
  p.exact = 0;
  p.perfect = 0;
  p.great = 0;
  p.good = 0;
  p.bad = 0;
  p.miss = 0;
  p.finished_at_ms = 0;
}

/**
 * Prunes disconnected/stale players, auto-transfers host if needed,
 * advances countdown -> playing when start_at_ms arrives, and transitions
 * playing -> finished when all active players have submitted results.
 * Returns { mutated: boolean, empty: boolean }.
 */
function reconcileRoom(room, nowMs, activeUserId = null) {
  let mutated = false;
  const staleLimit = (room.status === 'countdown' || room.status === 'playing')
    ? STALE_PLAYING_MS
    : STALE_LOBBY_MS;

  if (activeUserId != null) {
    const me = room.players.find((p) => Number(p.user_id) === Number(activeUserId));
    if (me) {
      me.last_seen_ms = nowMs;
      mutated = true;
    }
  }

  const beforeLen = room.players.length;
  room.players = room.players.filter((p) => {
    if (activeUserId != null && Number(p.user_id) === Number(activeUserId)) return true;
    const seen = Number(p.last_seen_ms || 0);
    return (nowMs - seen) <= staleLimit;
  });
  if (room.players.length !== beforeLen) {
    mutated = true;
  }

  if (room.players.length === 0) {
    return { mutated: true, empty: true };
  }

  // Ensure a valid host always exists
  const hasHost = room.players.some((p) => Number(p.user_id) === Number(room.host_user_id));
  if (!hasHost) {
    room.host_user_id = Number(room.players[0].user_id);
    mutated = true;
  }
  for (const p of room.players) {
    const shouldBeHost = Number(p.user_id) === Number(room.host_user_id);
    if (Boolean(p.is_host) !== shouldBeHost) {
      p.is_host = shouldBeHost;
      mutated = true;
    }
  }

  if (room.status === 'countdown' && room.start_at_ms > 0 && nowMs >= room.start_at_ms) {
    room.status = 'playing';
    for (const p of room.players) {
      if (p.state !== 'finished') p.state = 'playing';
    }
    mutated = true;
  }

  if (room.status === 'playing' && room.players.length > 0 && room.players.every((p) => p.state === 'finished')) {
    room.status = 'finished';
    mutated = true;
  }

  return { mutated, empty: false };
}

function formatRoomResponse(room) {
  const nowMs = Date.now();
  const players = room.players.map((p) => ({ ...p }));
  // Sort finished/playing standings copy by score desc -> acc desc -> finished_at asc
  const standings = [...players].sort((a, b) => {
    const aFin = a.state === 'finished' ? 1 : 0;
    const bFin = b.state === 'finished' ? 1 : 0;
    if (aFin !== bFin) return bFin - aFin;
    if (b.score !== a.score) return b.score - a.score;
    if (b.acc !== a.acc) return b.acc - a.acc;
    return (a.finished_at_ms || 0) - (b.finished_at_ms || 0);
  });
  return {
    ...room,
    players,
    standings,
    server_time_ms: nowMs,
  };
}

function sendClientError(res, status, message, code) {
  return res.status(status).json({ error: message, code });
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  attachTiming(req, res, 'rooms');
  res.setHeader('Cache-Control', 'no-store');

  let { action } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  let me;
  try {
    me = verifyToken(req);
  } catch (e) {
    return sendClientError(res, 401, '请先登录后再使用多人房间: ' + (e.message || 'Unauthorized'), 'unauthorized');
  }
  const myId = Number(me.id);
  if (!Number.isFinite(myId) || myId <= 0) {
    return sendClientError(res, 401, '无效的登录凭证', 'unauthorized');
  }

  await parseJsonBody(req);

  // 1. CREATE ROOM
  if (action === 'create') {
    if (req.method !== 'POST') return res.status(405).end();

    const maxPlayers = Math.min(
      MAX_PLAYERS_CAP,
      Math.max(2, parseInt(req.body?.max_players ?? DEFAULT_MAX_PLAYERS, 10) || DEFAULT_MAX_PLAYERS)
    );

    const profile = await fetchUserProfile(myId, me.username);
    if (profile.status === 'banned') {
      return sendClientError(res, 403, '您的账号已被封禁', 'account_banned');
    }

    const nowMs = Date.now();
    let createdRoom = null;
    for (let attempt = 0; attempt < 16; attempt++) {
      const code = generateRoomCode();
      const candidate = {
        code,
        status: 'lobby',
        host_user_id: myId,
        max_players: maxPlayers,
        round_id: 0,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
        start_at_ms: 0,
        chart: null,
        players: [makePlayerEntry(profile, true, nowMs)],
      };
      const ok = await redis.set(roomKey(code), JSON.stringify(candidate), 'EX', ROOM_TTL_SECONDS, 'NX');
      if (ok) {
        createdRoom = candidate;
        break;
      }
    }

    if (!createdRoom) {
      return sendClientError(res, 503, '房间号分配繁忙，请重试', 'room_code_exhausted');
    }

    const out = formatRoomResponse(createdRoom);
    return res.status(201).json({ room: out, data: out });
  }

  // 2. JOIN ROOM
  if (action === 'join') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    if (!code) {
      return sendClientError(res, 400, '请输入 6 位数字房间邀请码', 'invalid_room_code');
    }

    const profile = await fetchUserProfile(myId, me.username);
    if (profile.status === 'banned') {
      return sendClientError(res, 403, '您的账号已被封禁', 'account_banned');
    }

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) {
        return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');
      }

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');
      }

      const existing = room.players.find((p) => Number(p.user_id) === myId);
      if (existing) {
        existing.username = profile.username;
        existing.avatar_url = profile.avatar_url;
        existing.last_seen_ms = nowMs;
      } else {
        if (room.status === 'countdown' || room.status === 'playing') {
          return sendClientError(res, 409, '该房间正在游玩中，请等待本局结束后加入', 'match_in_progress');
        }
        if (room.players.length >= (room.max_players || DEFAULT_MAX_PLAYERS)) {
          return sendClientError(res, 409, '房间人数已满', 'room_full');
        }
        room.players.push(makePlayerEntry(profile, false, nowMs));
      }

      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 3. GET ROOM STATE (heartbeat + sync)
  if (action === 'state') {
    if (req.method !== 'GET') return res.status(405).end();
    const code = normalizeRoomCode(req.query?.code);
    if (!code) {
      return sendClientError(res, 400, '无效的 6 位房间邀请码', 'invalid_room_code');
    }

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) {
        return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');
      }

      const isMember = room.players.some((p) => Number(p.user_id) === myId);
      if (!isMember) {
        return sendClientError(res, 403, '您不在该房间中', 'not_in_room');
      }

      const nowMs = Date.now();
      const { mutated, empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      if (mutated) {
        await saveRoom(room);
      }
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 4. LEAVE ROOM
  if (action === 'leave') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    if (!code) {
      return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');
    }

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) {
        return res.status(200).json({ ok: true, room: null });
      }

      room.players = room.players.filter((p) => Number(p.user_id) !== myId);
      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs);
      if (empty) {
        await deleteRoom(code);
        return res.status(200).json({ ok: true, room: null });
      }

      await saveRoom(room);
      return res.status(200).json({ ok: true, room: formatRoomResponse(room) });
    });
  }

  // 5. PICK COMMUNITY CHART (Host only)
  if (action === 'pick-chart') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    const chartId = parseInt(req.body?.chart_id ?? req.body?.chartId, 10);
    if (!code) return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');
    if (!Number.isFinite(chartId) || chartId <= 0) {
      return sendClientError(res, 400, '仅支持选择社区在线谱面', 'community_chart_required');
    }

    // Verify chart exists in community Charts table before mutating room
    let chartSummary = null;
    try {
      const { rows } = await sql`
        SELECT id, title, artist, charter, difficulty, level_display, level_value, cover_url
        FROM Charts
        WHERE id = ${chartId}
        LIMIT 1
      `;
      if (rows.length === 0) {
        return sendClientError(res, 404, '未找到该社区谱面', 'chart_not_found');
      }
      const c = { ...rows[0] };
      rewriteUrlsInObject(c);
      chartSummary = {
        id: Number(c.id),
        title: String(c.title || ''),
        artist: String(c.artist || ''),
        charter: String(c.charter || ''),
        difficulty: String(c.difficulty || ''),
        level_display: String(c.level_display || ''),
        level_value: Number(c.level_value || 0),
        cover_url: String(c.cover_url || ''),
      };
    } catch (e) {
      console.error('[rooms:pick-chart] DB error:', e);
      return sendClientError(res, 500, '查询社区谱面失败', 'chart_lookup_failed');
    }

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      if (Number(room.host_user_id) !== myId) {
        return sendClientError(res, 403, '只有房主可以更换谱面', 'host_only');
      }
      if (room.status === 'countdown' || room.status === 'playing') {
        return sendClientError(res, 409, '游玩进行中无法更换谱面', 'match_in_progress');
      }

      room.chart = chartSummary;
      room.status = 'lobby';
      room.start_at_ms = 0;
      for (const p of room.players) {
        resetPlayerMatchState(p);
      }

      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 6. READY TOGGLE
  if (action === 'ready') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    if (!code) return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');
    const ready = Boolean(req.body?.ready);

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      const player = room.players.find((p) => Number(p.user_id) === myId);
      if (!player) return sendClientError(res, 403, '您不在该房间中', 'not_in_room');
      if (room.status !== 'lobby') {
        return sendClientError(res, 409, '当前状态无法切换准备', 'invalid_room_state');
      }
      if (ready && !room.chart) {
        return sendClientError(res, 400, '请等待房主先选择社区谱面', 'chart_required');
      }

      player.ready = ready;
      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 7. START MATCH (Host only, synchronized start_at_ms)
  if (action === 'start') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    if (!code) return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');

    const countdownMs = Math.min(
      10000,
      Math.max(3000, parseInt(req.body?.countdown_ms ?? DEFAULT_COUNTDOWN_MS, 10) || DEFAULT_COUNTDOWN_MS)
    );

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      if (Number(room.host_user_id) !== myId) {
        return sendClientError(res, 403, '只有房主可以开始游戏', 'host_only');
      }
      if (room.status !== 'lobby') {
        return sendClientError(res, 409, '房间当前不在等待大厅状态', 'invalid_room_state');
      }
      if (!room.chart || !room.chart.id) {
        return sendClientError(res, 400, '请先选择一首社区谱面', 'chart_required');
      }

      const unreadyGuests = room.players.filter((p) => Number(p.user_id) !== myId && !p.ready);
      if (unreadyGuests.length > 0) {
        return sendClientError(res, 409, '还有成员尚未准备就绪', 'players_not_ready');
      }

      room.round_id = Number(room.round_id || 0) + 1;
      room.status = 'countdown';
      room.start_at_ms = nowMs + countdownMs;
      for (const p of room.players) {
        resetPlayerMatchState(p);
        p.ready = true;
        p.state = 'playing';
      }

      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 8. FINISH MATCH (Submit player settlement score)
  if (action === 'finish') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    if (!code) return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      const player = room.players.find((p) => Number(p.user_id) === myId);
      if (!player) return sendClientError(res, 403, '您不在该房间中', 'not_in_room');

      const roundId = req.body?.round_id !== undefined ? Number(req.body.round_id) : null;
      if (roundId !== null && Number.isFinite(roundId) && roundId > 0 && roundId !== Number(room.round_id)) {
        return sendClientError(res, 409, '对局轮次已过期', 'stale_round');
      }

      const clampInt = (v, max = 10_000_000) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
      const rawAcc = Number(req.body?.acc ?? 0);
      const acc = Number.isFinite(rawAcc) ? Math.max(0, Math.min(1, rawAcc > 1.0001 ? rawAcc / 100.0 : rawAcc)) : 0;

      player.score = clampInt(req.body?.score, 1_010_000);
      player.acc = Math.round(acc * 10000) / 10000;
      player.grade = String(req.body?.grade || '').slice(0, 8);
      player.max_combo = clampInt(req.body?.max_combo, 100_000);
      player.exact = clampInt(req.body?.exact, 100_000);
      player.perfect = clampInt(req.body?.perfect, 100_000);
      player.great = clampInt(req.body?.great, 100_000);
      player.good = clampInt(req.body?.good, 100_000);
      player.bad = clampInt(req.body?.bad, 100_000);
      player.miss = clampInt(req.body?.miss, 100_000);
      player.state = 'finished';
      player.finished_at_ms = nowMs;

      if (room.players.every((p) => p.state === 'finished')) {
        room.status = 'finished';
      }

      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 9. RESET ROOM BACK TO LOBBY (Host only)
  if (action === 'reset') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    if (!code) return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      if (Number(room.host_user_id) !== myId) {
        return sendClientError(res, 403, '只有房主可以重置房间', 'host_only');
      }

      room.status = 'lobby';
      room.start_at_ms = 0;
      for (const p of room.players) {
        resetPlayerMatchState(p);
      }

      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  // 10. KICK PLAYER (Host only)
  if (action === 'kick') {
    if (req.method !== 'POST') return res.status(405).end();
    const code = normalizeRoomCode(req.body?.code ?? req.query?.code);
    const targetId = parseInt(req.body?.user_id ?? req.body?.userId, 10);
    if (!code) return sendClientError(res, 400, '无效的房间邀请码', 'invalid_room_code');
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return sendClientError(res, 400, '无效的目标成员', 'invalid_request');
    }

    return withRoomLock(code, async () => {
      const room = await loadRoom(code);
      if (!room) return sendClientError(res, 404, '房间不存在或已解散', 'room_not_found');

      const nowMs = Date.now();
      const { empty } = reconcileRoom(room, nowMs, myId);
      if (empty) {
        await deleteRoom(code);
        return sendClientError(res, 404, '房间已解散', 'room_not_found');
      }

      if (Number(room.host_user_id) !== myId) {
        return sendClientError(res, 403, '只有房主可以移出成员', 'host_only');
      }
      if (targetId === myId) {
        return sendClientError(res, 400, '不能移出自己', 'invalid_request');
      }

      room.players = room.players.filter((p) => Number(p.user_id) !== targetId);
      reconcileRoom(room, nowMs, myId);
      await saveRoom(room);
      const out = formatRoomResponse(room);
      return res.status(200).json({ room: out, data: out });
    });
  }

  return sendClientError(res, 404, 'Invalid action', 'invalid_action');
}
