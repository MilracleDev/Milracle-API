/* eslint-env node */
import { sql } from '@vercel/postgres';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { JWT_SECRET } from '../_utils/config.js';
import { verifyToken } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import redis from '../_utils/redis.js';
import logger from '../_utils/logger.js';

// Handle all user-related endpoints: /api/v2/user?action=update|change-password|detail|follow|list
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';
import { sendEmailChangeEmail, isEmailConfigured } from '../_utils/email.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeUserDetailPayload(payload) {
  if (!payload || !payload.data || !Array.isArray(payload.data.charts)) return payload;
  for (const chart of payload.data.charts) {
    if (typeof chart.assets_manifest === 'string') {
      try {
        chart.assets_manifest = chart.assets_manifest ? JSON.parse(chart.assets_manifest) : [];
      } catch {
        chart.assets_manifest = [];
      }
    } else if (!Array.isArray(chart.assets_manifest)) {
      chart.assets_manifest = [];
    }
  }
  return payload;
}

// 用户名每 365 天只能修改一次
const USERNAME_COOLDOWN_MS = 365 * 24 * 60 * 60 * 1000;

// 统一按北京时间格式化（与前端展示口径一致）
function formatShanghai(date) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

// 冷却期状态：blocked=true 表示仍在冷却，nextAt/nextAtText 为下次可改名时间
function usernameCooldown(lastChangedAt) {
  if (!lastChangedAt) return { blocked: false, nextAt: null, nextAtText: '' };
  const last = new Date(lastChangedAt).getTime();
  if (!last) return { blocked: false, nextAt: null, nextAtText: '' };
  const next = new Date(last + USERNAME_COOLDOWN_MS);
  if (next.getTime() <= Date.now()) return { blocked: false, nextAt: null, nextAtText: '' };
  return { blocked: true, nextAt: next.toISOString(), nextAtText: formatShanghai(next) };
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  attachTiming(req, res, 'user');
  let { action, id } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // 当前用户身份与会话有效性检查: /api/v2/user?action=me
  if (action === 'me') {
    if (req.method !== 'GET') return res.status(405).end();
    let decoded;
    try {
      decoded = verifyToken(req);
    } catch (e) {
      return res.status(401).json({ error: 'Unauthorized: ' + (e.message || 'Invalid token') });
    }

    try {
      const { rows } = await sql`
        SELECT id, username, email, avatar_url, bio, role, status, milkloud_id, created_at, username_updated_at, github_id, github_username
        FROM Users
        WHERE id = ${decoded.id}
      `;
      if (rows.length === 0) return res.status(401).json({ error: 'User not found' });
      const user = rows[0];
      if (user.status === 'banned') {
        return res.status(403).json({ error: '账号已被封禁' });
      }
      rewriteUrlsInObject(user);
      return res.status(200).json({ user, data: user });
    } catch (e) {
      console.error('user:me error:', e);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  // 用户列表查询（action=list）允许公开访问，无需鉴权
  if (action === 'list') {
    if (req.method !== 'GET') return res.status(405).end();
    // 支持分页、排序和筛选参数
    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 200);
    const offset = (page - 1) * limit;
    const sort = req.query.sort === 'username' ? 'username' : (req.query.sort === 'role' ? 'role' : 'created_at');
    const order = (req.query.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const roleFilter = req.query.role || null;
    const statusFilter = req.query.status || null;
    const q = req.query.q ? String(req.query.q).trim() : null;

    // 尝试解析当前用户，用于计算 is_following；管理员列表额外可见 email/status/role
    let currentUserId = null;
    let viewerIsAdmin = false;
    try {
      const authHeader = req.headers.authorization;
      if (authHeader) {
        const user = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        currentUserId = user && user.id ? user.id : null;
        viewerIsAdmin = !!(user && user.role === 'admin');
      }
    } catch { /* not authenticated */ }
    // 公开列表绝不返回 email/role/status（防全站邮箱枚举）
    const listFields = viewerIsAdmin
      ? 'u.id, u.username, u.email, u.avatar_url, u.bio, u.role, u.status, u.created_at'
      : 'u.id, u.username, u.avatar_url, u.bio, u.created_at';

    try {
      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = redis.key(`users:list:page:${page}:limit:${limit}:sort:${sort}:order:${order}:role:${roleFilter||''}:status:${statusFilter||''}:q:${q||''}:viewer:${currentUserId||'anon'}`);

      // Fast local cache path
      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          logger.info(`[timing:phase] user local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json(localHit);
        }
        logger.info(`[timing:phase] user local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) {
        console.warn('user: local cache check failed', e && e.message ? e.message : e);
      }

      // Measure remote cache latency and allow stale-serve if slow
      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      logger.info(`[timing:phase] user cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          // background refresh
          (async () => {
            try {
              let whereClause = 'WHERE 1=1';
              const params = [];
              let idx = 1;
              if (roleFilter) { whereClause += ` AND role = $${idx}`; params.push(roleFilter); idx++; }
              if (statusFilter) { whereClause += ` AND status = $${idx}`; params.push(statusFilter); idx++; }
              if (q) {
                whereClause += viewerIsAdmin
                  ? ` AND (username ILIKE $${idx} OR email ILIKE $${idx})`
                  : ` AND username ILIKE $${idx}`;
                params.push('%' + q + '%'); idx++;
              }

              const totalRes = await sql.query(`SELECT COUNT(*) as count FROM Users ${whereClause}`, params);
              const total = parseInt(totalRes.rows[0].count, 10) || 0;

              const query = `
                SELECT ${listFields},
                  COALESCE(followers.count, 0)::int AS followers_count,
                  COALESCE(following.count, 0)::int AS following_count
                FROM Users u
                LEFT JOIN (
                  SELECT following_id, COUNT(*) as count
                  FROM Follows
                  GROUP BY following_id
                ) followers ON followers.following_id = u.id
                LEFT JOIN (
                  SELECT follower_id, COUNT(*) as count
                  FROM Follows
                  GROUP BY follower_id
                ) following ON following.follower_id = u.id
                ${whereClause}
                ORDER BY ${sort} ${order}
                LIMIT $${idx} OFFSET $${idx + 1}
              `;

              params.push(limit); params.push(offset);
              const usersRes = await sql.query(query, params);
              const rows = usersRes.rows || [];

              if (currentUserId && rows.length > 0) {
                const ids = rows.map(r => r.id);
                const eRes = await sql.query(`SELECT following_id FROM Follows WHERE follower_id = $1 AND following_id = ANY($2::int[])`, [currentUserId, ids]);
                const followedSet = new Set(eRes.rows.map(r => r.following_id));
                rows.forEach(r => { r.is_following = followedSet.has(r.id); });
              } else {
                rows.forEach(r => { r.is_following = false; });
              }

              rows.forEach(rewriteUrlsInObject);
              const fresh = { data: rows, page, limit, total };
              await cache.set(cacheKey, fresh, 60);
              try { localCache.set(cacheKey, fresh, 30); } catch { /* best-effort: ignore */ }
              logger.info('user: background refreshed users list', cacheKey);
            } catch {
              /* ignore */
            }
          })();

          logger.log('user: serving stale local list due to slow redis', cacheKey);
          return res.status(200).json(stale);
        }
      }

      if (cached) {
        try { localCache.set(cacheKey, cached, 30); } catch { /* best-effort: ignore */ }
        return res.status(200).json(cached);
      }

      // Cache miss — fetch from DB and populate caches
      const result = await cache.fetchOrSet(cacheKey, async () => {
        let whereClause = 'WHERE 1=1';
        const params = [];
        let idx = 1;
        if (roleFilter) { whereClause += ` AND role = $${idx}`; params.push(roleFilter); idx++; }
        if (statusFilter) { whereClause += ` AND status = $${idx}`; params.push(statusFilter); idx++; }
        if (q) {
          whereClause += viewerIsAdmin
            ? ` AND (username ILIKE $${idx} OR email ILIKE $${idx})`
            : ` AND username ILIKE $${idx}`;
          params.push('%' + q + '%'); idx++;
        }

        const totalRes = await sql.query(`SELECT COUNT(*) as count FROM Users ${whereClause}`, params);
        const total = parseInt(totalRes.rows[0].count, 10) || 0;

        const query = `
          SELECT ${listFields},
            COALESCE(followers.count, 0)::int AS followers_count,
            COALESCE(following.count, 0)::int AS following_count
          FROM Users u
          LEFT JOIN (
            SELECT following_id, COUNT(*) as count
            FROM Follows
            GROUP BY following_id
          ) followers ON followers.following_id = u.id
          LEFT JOIN (
            SELECT follower_id, COUNT(*) as count
            FROM Follows
            GROUP BY follower_id
          ) following ON following.follower_id = u.id
          ${whereClause}
          ORDER BY ${sort} ${order}
          LIMIT $${idx} OFFSET $${idx + 1}
        `;

        params.push(limit); params.push(offset);
        const usersRes = await sql.query(query, params);
        const rows = usersRes.rows || [];

        if (currentUserId && rows.length > 0) {
          const ids = rows.map(r => r.id);
          const eRes = await sql.query(`SELECT following_id FROM Follows WHERE follower_id = $1 AND following_id = ANY($2::int[])`, [currentUserId, ids]);
          const followedSet = new Set(eRes.rows.map(r => r.following_id));
          rows.forEach(r => { r.is_following = followedSet.has(r.id); });
        } else {
          rows.forEach(r => { r.is_following = false; });
        }

        rows.forEach(rewriteUrlsInObject);
        return { data: rows, page, limit, total };
      }, 60);

      try { localCache.set(cacheKey, result, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json(result);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Database error' });
    }
  }

  // Parse JSON body for POST requests if needed (robust parsing)
  if (!req.body && req.method === 'POST') {
    let body = '';
    try {
      for await (const chunk of req) {
        body += chunk.toString();
      }
    } catch {
      // ignore
    }
    try {
      req.body = body ? JSON.parse(body) : {};
    } catch {
      req.body = {};
    }
  }

  // 更换邮箱第一步：向「新邮箱」发送验证码（需登录）
  if (action === 'send-email-code') {
    if (req.method !== 'POST') return res.status(405).end();

    let me;
    try {
      me = verifyToken(req);
    } catch (err) {
      return res.status(401).json({ error: err.message });
    }

    const newEmail = String(req.body?.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(newEmail)) {
      return res.status(400).json({ error: '邮箱格式不正确', code: 'invalid_email' });
    }

    try {
      // 身份确认：必须提供并校验当前密码，防止会话被盗后直接改绑邮箱
      const password = String(req.body?.password ?? '');
      if (!password) {
        return res.status(400).json({ error: '请输入当前密码以确认身份', code: 'password_required' });
      }
      const { rows: pwRows } = await sql`SELECT password_hash FROM Users WHERE id = ${me.id}`;
      if (!pwRows.length) return res.status(404).json({ error: 'User not found' });
      const passwordOk = await bcrypt.compare(password, pwRows[0].password_hash || '');
      if (!passwordOk) {
        return res.status(401).json({ error: '当前密码不正确', code: 'password_incorrect' });
      }

      // 已被他人占用 / 与当前邮箱相同：直接拒绝，避免白跑一次验证码
      const { rows: taken } = await sql`SELECT id FROM Users WHERE email = ${newEmail} AND id <> ${me.id}`;
      if (taken.length > 0) {
        return res.status(409).json({ error: '该邮箱已被其他账号使用', code: 'email_taken' });
      }
      const { rows: mine } = await sql`SELECT email FROM Users WHERE id = ${me.id}`;
      if (mine.length && String(mine[0].email || '').toLowerCase() === newEmail) {
        return res.status(400).json({ error: '新邮箱与当前邮箱相同', code: 'email_unchanged' });
      }

      // 频率限制：同一账号 30 秒一次
      try {
        const rlKey = redis.key(`emailchange_rl:${me.id}`);
        const ok = await redis.set(rlKey, '1', 'EX', 30, 'NX');
        if (!ok) return res.status(429).json({ error: '操作过于频繁，请 30 秒后再试', code: 'rate_limited' });
      } catch (e) {
        console.warn('Rate limiter (send-email-code) failed, allowing request', e && e.message ? e.message : e);
      }

      const code = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await sql`
        INSERT INTO EmailChangeCodes (email, user_id, code, expires_at)
        VALUES (${newEmail}, ${me.id}, ${code}, ${expiresAt})
        ON CONFLICT (email)
        DO UPDATE SET user_id = ${me.id}, code = ${code}, expires_at = ${expiresAt}
      `;

      try {
        await redis.set(redis.key(`emailchange:${me.id}:${newEmail}`), code, 'EX', 600);
      } catch (e) {
        console.warn('Failed to cache email change code in Redis', e && e.message ? e.message : e);
      }

      let sendInfo = null;
      try {
        if (!isEmailConfigured()) {
          console.warn('Email not configured; skipping sending email change code.');
          sendInfo = { ok: false, skipped: true, message: 'SMTP not configured' };
        } else {
          sendInfo = await sendEmailChangeEmail(newEmail, code);
        }
      } catch (e) {
        console.error('Failed to send email change code:', e && e.message ? e.message : e);
        return res.status(500).json({ error: '验证码发送失败，请稍后重试', code: 'email_send_failed' });
      }

      const resp = { message: '验证码已发送至新邮箱', email: newEmail };
      if (process.env.NODE_ENV !== 'production') {
        resp.code = code;
        if (sendInfo && sendInfo.messageId) resp.messageId = sendInfo.messageId;
      }
      if (!isEmailConfigured()) {
        resp.warning = 'SMTP not configured, email sending was skipped.';
      }
      return res.status(200).json(resp);
    } catch (error) {
      console.error('user:send-email-code error:', error);
      return res.status(500).json({ error: 'Database error' });
    }
  }

  // 更换邮箱第二步：校验验证码并换绑（需登录）
  if (action === 'change-email') {
    if (req.method !== 'POST') return res.status(405).end();

    let me;
    try {
      me = verifyToken(req);
    } catch (err) {
      return res.status(401).json({ error: err.message });
    }

    const newEmail = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    if (!EMAIL_RE.test(newEmail)) {
      return res.status(400).json({ error: '邮箱格式不正确', code: 'invalid_email' });
    }
    if (!code) {
      return res.status(400).json({ error: '请输入验证码', code: 'code_required' });
    }

    try {
      // 防爆破：同一账号对同一邮箱最多尝试 10 次
      try {
        const attemptKey = redis.key(`emailchange_attempts:${me.id}:${newEmail}`);
        const attempts = parseInt((await redis.get(attemptKey)) || '0', 10);
        if (attempts >= 10) {
          return res.status(429).json({ error: '验证码错误次数过多，请重新获取', code: 'too_many_attempts' });
        }
        await redis.set(attemptKey, String(attempts + 1), 'EX', 600);
      } catch (e) {
        console.warn('Attempt limiter (change-email) failed, allowing request', e && e.message ? e.message : e);
      }

      let valid = false;
      try {
        const cached = await redis.get(redis.key(`emailchange:${me.id}:${newEmail}`));
        if (cached) valid = String(cached) === code;
      } catch (e) {
        console.warn('Email change code lookup in Redis failed', e && e.message ? e.message : e);
      }

      if (!valid) {
        const { rows } = await sql`
          SELECT code, expires_at FROM EmailChangeCodes
          WHERE email = ${newEmail} AND user_id = ${me.id}
        `;
        if (rows.length
          && String(rows[0].code) === code
          && new Date(rows[0].expires_at).getTime() > Date.now()) {
          valid = true;
        }
      }

      if (!valid) {
        return res.status(400).json({ error: '验证码错误或已过期', code: 'invalid_code' });
      }

      // 二次确认邮箱未被占用（并发保护）
      const { rows: taken } = await sql`SELECT id FROM Users WHERE email = ${newEmail} AND id <> ${me.id}`;
      if (taken.length > 0) {
        return res.status(409).json({ error: '该邮箱已被其他账号使用', code: 'email_taken' });
      }

      const { rows } = await sql`
        UPDATE Users SET email = ${newEmail} WHERE id = ${me.id}
        RETURNING id, username, email, avatar_url, bio, role, status, milkloud_id, created_at, username_updated_at, github_id, github_username
      `;
      if (rows.length === 0) return res.status(404).json({ error: 'User not found' });

      // 验证码一次性：用掉即删
      try { await sql`DELETE FROM EmailChangeCodes WHERE email = ${newEmail}`; } catch { /* best-effort: ignore */ }
      try { await redis.del(redis.key(`emailchange:${me.id}:${newEmail}`)); } catch { /* best-effort: ignore */ }
      try { await redis.del(redis.key(`emailchange_attempts:${me.id}:${newEmail}`)); } catch { /* best-effort: ignore */ }

      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern('users:list:*');
        await cache.invalidatePattern(`users:detail:${me.id}:*`);
        await cache.invalidatePattern(`users:get:${me.id}:*`);
        try { localCache.delPrefix('users:'); } catch { /* best-effort: ignore */ }
      } catch (e) { console.warn('Cache invalidate after email change failed', e && e.message ? e.message : e); }

      const user = rows[0];
      rewriteUrlsInObject(user);
      return res.status(200).json({ message: '邮箱更换成功', user, data: user });
    } catch (error) {
      console.error('user:change-email error:', error);
      if (error && error.code === '23505') {
        return res.status(409).json({ error: '该邮箱已被其他账号使用', code: 'email_taken' });
      }
      return res.status(500).json({ error: 'Database error' });
    }
  }

  // 用户操作（如update、change-password、follow）需要鉴权：
  // - 普通用户可以修改自己的信息或密码
  // - 管理员可以通过 ?id= 来操作其他用户
  if (action === 'update') {
    // POST /api/v2/user?action=update
    if (req.method !== 'POST') return res.status(405).end();


    // Verify token (supports Authorization header or cookie fallback)
    let userId, userRole;
    let decodedUser;
    try {
      decodedUser = verifyToken(req);
    } catch (err) {
      return res.status(401).json({ error: err.message });
    }
    userId = decodedUser.id;
    userRole = decodedUser.role;

    // Allow users to update their own profile. Admins can update any user's profile by passing ?id=.
    // Default target id is the authenticated user's id.
    const targetId = req.query?.id ? parseInt(req.query.id, 10) : userId;
    if (!targetId) {
      return res.status(400).json({ error: 'Target user id required' });
    }
    if (userRole !== 'admin' && targetId !== userId) {
      return res.status(403).json({ error: 'Admin privileges required to update other users' });
    }

    // Accept fields from body or query param (fallback)
    const username = req.body?.username ?? req.query?.username;
    const bio = req.body?.bio ?? req.query?.bio;
    // Accept common variations of avatar field
    const avatar_url = req.body?.avatar_url ?? req.body?.avatarUrl ?? req.body?.avatar ?? req.query?.avatar_url ?? req.query?.avatarUrl ?? req.query?.avatar;
    // Allow linking/unlinking milkloud_id
    const milkloud_id = req.body?.milkloud_id !== undefined ? req.body.milkloud_id : req.query?.milkloud_id;
    // GitHub 解绑：github_id 仅允许显式传 null；绑定必须走 GitHub 授权（防伪造他人身份）
    const github_id = req.body?.github_id !== undefined ? req.body.github_id : req.query?.github_id;

    try {
      if (username === undefined && bio === undefined && avatar_url === undefined && milkloud_id === undefined && github_id === undefined) {
        // Try to provide better debug info (do not leak values)
        const keys = Object.keys(req.body || {});
        return res.status(400).json({ error: 'No fields to update', receivedKeys: keys });
      }

      // 用户名每 365 天只能改一次：只有确实改名时才校验冷却期
      let usernameChanged = false;
      if (username !== undefined) {
        const { rows: currentRows } = await sql`
          SELECT username, username_updated_at FROM Users WHERE id = ${targetId}
        `;
        if (currentRows.length === 0) return res.status(404).json({ error: 'User not found' });

        const current = currentRows[0];
        const nextUsername = String(username ?? '').trim();
        if (!nextUsername) {
          return res.status(400).json({ error: '用户名不能为空', code: 'invalid_username' });
        }
        if (nextUsername !== current.username) {
          const cd = usernameCooldown(current.username_updated_at);
          // 管理员可绕过冷却期（管理台协助改名），普通用户受限
          if (cd.blocked && userRole !== 'admin') {
            return res.status(403).json({
              error: `用户名每年仅可修改一次，下次可修改时间为 ${cd.nextAtText}`,
              code: 'username_change_cooldown',
              nextAllowedAt: cd.nextAt,
              usernameUpdatedAt: current.username_updated_at,
            });
          }
          usernameChanged = true;
        }
      }

      // Build fields for dynamic update
      const updates = [];
      const params = [];
      const setColumn = (column, value) => {
        params.push(value);
        updates.push(`${column} = $${params.length}`);
      };
      if (username !== undefined) setColumn('username', String(username ?? '').trim());
      if (bio !== undefined) setColumn('bio', bio);
      if (avatar_url !== undefined) setColumn('avatar_url', avatar_url);
      if (milkloud_id !== undefined) setColumn('milkloud_id', milkloud_id);
      // GitHub 解绑：github_id 只能置空（绑定必须走 GitHub 授权，防止伪造他人 GitHub 身份）
      if (github_id !== undefined) {
        if (github_id !== null) {
          return res.status(400).json({ error: 'GitHub 绑定需通过 GitHub 授权完成', code: 'github_id_readonly' });
        }
        setColumn('github_id', null);
        setColumn('github_username', null);
      }
      // 改名成功即重新开始冷却期计时
      if (usernameChanged) updates.push('username_updated_at = NOW()');

      if (updates.length > 0) {
        params.push(targetId);
        const query = `UPDATE Users SET ${updates.join(', ')} WHERE id = $${params.length}`;
        await sql.query(query, params);
      }

      // Return the updated user data so front-end can update localStorage safely.
      const userResult = await sql`
        SELECT id, username, email, avatar_url, bio, role, created_at, milkloud_id, username_updated_at, github_id, github_username
        FROM Users
        WHERE id = ${targetId}
      `;

      // Invalidate caches for this user and user lists
      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern('users:list:*');
        await cache.invalidatePattern(`users:detail:${targetId}:*`);
        await cache.invalidatePattern(`users:get:${targetId}:*`);
        try { localCache.delPrefix('users:'); } catch { /* best-effort: ignore */ }
      } catch (e) { console.warn('Cache invalidate after user update failed', e && e.message ? e.message : e); }

      // Rewrite any URLs in the returned user object if FILE_CDN_DOMAIN is set
      rewriteUrlsInObject(userResult.rows[0]);
      const cdAfter = usernameCooldown(userResult.rows[0] && userResult.rows[0].username_updated_at);
      return res.status(200).json({
        message: 'Profile updated successfully',
        user: userResult.rows[0],
        data: userResult.rows[0],
        usernameChange: { allowed: !cdAfter.blocked, nextAllowedAt: cdAfter.nextAt },
      });
    } catch (error) {
      console.error(error);
      // 用户名唯一约束冲突
      if (error && error.code === '23505') {
        return res.status(409).json({ error: '该用户名已被使用', code: 'username_taken' });
      }
      return res.status(500).json({ error: 'Database error' });
    }
  }

  if (action === 'change-password') {
    // POST /api/v2/user?action=change-password
    if (req.method !== 'POST') return res.status(405).end();


    // Verify token (supports Authorization header or cookie fallback)
    let userId, userRole;
    let decodedUser;
    try {
      decodedUser = verifyToken(req);
    } catch (err) {
      return res.status(401).json({ error: err.message });
    }
    userId = decodedUser.id;
    userRole = decodedUser.role;

    // Allow users to change their own password. Admins may change any user's password without providing the old password.
    // If an admin wants to change another user's password, they can pass ?id=<userId> and must have role 'admin'.
    const changeTargetId = req.query?.id ? parseInt(req.query.id, 10) : userId;
    if (!changeTargetId) {
      return res.status(400).json({ error: 'Target user id required' });
    }
    if (userRole !== 'admin' && changeTargetId !== userId) {
      return res.status(403).json({ error: 'Admin privileges required to change other users\' passwords' });
    }

    const { oldPassword, newPassword } = req.body;
    if (!newPassword) return res.status(400).json({ error: 'New password is required' });

    try {
      const { rows } = await sql`SELECT password_hash FROM Users WHERE id = ${changeTargetId}`;
      if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
      const user = rows[0];

      if (userRole !== 'admin') {
        // non-admins must provide oldPassword and it must match
        if (!oldPassword) return res.status(400).json({ error: 'Old password is required' });
        const isMatch = await bcrypt.compare(oldPassword, user.password_hash);
        if (!isMatch) return res.status(401).json({ error: 'Incorrect old password' });
      }

      const salt = await bcrypt.genSalt(10);
      const newPasswordHash = await bcrypt.hash(newPassword, salt);
      await sql`UPDATE Users SET password_hash = ${newPasswordHash} WHERE id = ${changeTargetId}`;

      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern('users:list:*');
        await cache.invalidatePattern(`users:detail:${changeTargetId}:*`);
        await cache.invalidatePattern(`users:get:${changeTargetId}:*`);
        try { localCache.delPrefix('users:'); } catch { /* best-effort: ignore */ }
      } catch (e) { console.warn('Cache invalidate after password change failed', e && e.message ? e.message : e); }

      return res.status(200).json({ message: 'Password updated successfully' });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Database error' });
    }
  }

  if (action === 'detail') {
    // GET /api/v2/user?action=detail&id=123
    if (req.method !== 'GET') return res.status(405).end();

    if (!id) return res.status(400).json({ error: 'User ID required' });

    try {
      // Determine current user (optional) to compute is_following
      let currentUserId = null;
      let viewerPrivileged = false;
      try {
        const authHeader = req.headers.authorization;
        if (authHeader) {
          const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
          currentUserId = decoded && decoded.id ? decoded.id : null;
          viewerPrivileged = !!(decoded && (decoded.role === 'admin' || decoded.role === 'reviewer' || decoded.role === 'moderator'));
        }
      } catch { /* ignore */ }

      // 公开视角只展示已上架谱面；本人/特权角色可见全部状态
      const isSelfOrPrivileged = !!(currentUserId && (currentUserId === Number(id) || viewerPrivileged));

      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = redis.key(`users:detail:${id}:viewer:${currentUserId||'anon'}`);

      // Fast local cache
      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          console.info(`[timing:phase] user local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json(normalizeUserDetailPayload(localHit));
        }
        console.info(`[timing:phase] user local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) { console.warn('user: local cache check failed', e && e.message ? e.message : e); }

      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      console.info(`[timing:phase] user cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          (async () => {
            try {
              const userResult = await sql`
                SELECT id, username, avatar_url, bio, created_at, milkloud_id,
                  (SELECT COUNT(*) FROM Follows f WHERE f.following_id = Users.id)::int AS followers_count,
                  (SELECT COUNT(*) FROM Follows f WHERE f.follower_id = Users.id)::int AS following_count,
                  EXISTS (
                    SELECT 1 FROM Follows f WHERE f.follower_id = ${currentUserId} AND f.following_id = Users.id
                  ) AS is_following
                FROM Users
                WHERE id = ${id}
              `;
              if (userResult.rows.length) {
                const user = userResult.rows[0];
                user.is_following = !!user.is_following;
                // 注意：@vercel/postgres 的 sql 模板标签会把每个 ${} 都当成绑定参数，
                // 不支持拼接 SQL 片段（会把片段变成 $2，导致 `uploader_id = $1$2` 语法错误）。
                // 条件片段必须用 sql.query 显式传参拼接。
                const chartsResult = await sql.query(
                  `SELECT * FROM Charts WHERE uploader_id = $1${isSelfOrPrivileged ? '' : " AND status = 'approved'"} ORDER BY created_at DESC LIMIT 100`,
                  [id]
                );
                rewriteUrlsInObject(user);
                chartsResult.rows.forEach(rewriteUrlsInObject);
                const fresh = { data: { ...user, charts: chartsResult.rows } };
                await cache.set(cacheKey, fresh, 60);
                try { localCache.set(cacheKey, fresh, 30); } catch { /* best-effort: ignore */ }
                console.info('user: background refreshed user detail', cacheKey);
              }
            } catch { /* ignore */ }
          })();

          console.log('user: serving stale local detail due to slow redis', cacheKey);
          return res.status(200).json(normalizeUserDetailPayload(stale));
        }
      }

      const payload = await cache.fetchOrSet(cacheKey, async () => {
        // is_following 合并进主查询（EXISTS 子查询），省掉一次独立往返；
        // currentUserId 为 null 时 EXISTS 自然为 false，与原先行为一致。
        const userResult = await sql`
          SELECT id, username, avatar_url, bio, created_at, milkloud_id,
            (SELECT COUNT(*) FROM Follows f WHERE f.following_id = Users.id)::int AS followers_count,
            (SELECT COUNT(*) FROM Follows f WHERE f.follower_id = Users.id)::int AS following_count,
            EXISTS (
              SELECT 1 FROM Follows f WHERE f.follower_id = ${currentUserId} AND f.following_id = Users.id
            ) AS is_following
          FROM Users
          WHERE id = ${id}
        `;

        if (userResult.rows.length === 0) return null;

        const user = userResult.rows[0];
        user.is_following = !!user.is_following;

        // 同上：条件片段走 sql.query，避免模板标签把片段参数化造成语法错误。
        const chartsResult = await sql.query(
          `SELECT * FROM Charts WHERE uploader_id = $1${isSelfOrPrivileged ? '' : " AND status = 'approved'"} ORDER BY created_at DESC LIMIT 100`,
          [id]
        );

        // Rewrite URLs
        rewriteUrlsInObject(user);
        chartsResult.rows.forEach(rewriteUrlsInObject);

        return { data: { ...user, charts: chartsResult.rows } };
      });

      if (!payload) return res.status(404).json({ error: 'User not found' });
      normalizeUserDetailPayload(payload);
      try { localCache.set(cacheKey, payload, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json(payload);
    } catch (error) {
      console.error('user: detail error:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  if (action === 'get') {
    // GET /api/v2/user?action=get&id=123
    if (!id) return res.status(400).json({ error: 'User ID required' });

    try {
      let currentUserId = null;
      let viewerIsAdmin = false;
      try {
        const authHeader = req.headers.authorization;
        if (authHeader) {
          const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
          currentUserId = decoded && decoded.id ? decoded.id : null;
          viewerIsAdmin = !!(decoded && decoded.role === 'admin');
        }
      } catch { /* ignore */ }

      // 本人或管理员可见完整字段；公开请求绝不返回 email/role/status/github 绑定等
      const isSelfOrAdmin = !!(currentUserId && (currentUserId === Number(id) || viewerIsAdmin));
      const getFields = isSelfOrAdmin
        ? 'id, username, email, avatar_url, bio, role, status, milkloud_id, created_at, username_updated_at, github_id, github_username'
        : 'id, username, avatar_url, bio, created_at';

      const cache = (await import('../_utils/cache.js')).default;
      const localCache = (await import('../_utils/localCache.js')).default;
      const cacheKey = redis.key(`users:get:${id}:viewer:${currentUserId||'anon'}`);

      try {
        const localStart = Date.now();
        const localHit = localCache.get(cacheKey);
        const localMs = Date.now() - localStart;
        if (localHit) {
          console.info(`[timing:phase] user local_cache_get ${cacheKey} ${localMs}ms hit`);
          return res.status(200).json(localHit);
        }
        console.info(`[timing:phase] user local_cache_get ${cacheKey} ${localMs}ms miss`);
      } catch (e) { console.warn('user: local cache check failed', e && e.message ? e.message : e); }

      const cacheGetStart = Date.now();
      const cached = await cache.get(cacheKey);
      const cacheGetMs = Date.now() - cacheGetStart;
      console.info(`[timing:phase] user cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

      const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
      if (cacheGetMs > STALE_THRESHOLD_MS) {
        const stale = localCache.get(cacheKey, true);
        if (stale) {
          (async () => {
            try {
              const { rows } = await sql.query(`
                SELECT ${getFields},
                  (SELECT COUNT(*) FROM Follows f WHERE f.following_id = Users.id)::int AS followers_count,
                  (SELECT COUNT(*) FROM Follows f WHERE f.follower_id = Users.id)::int AS following_count
                FROM Users
                WHERE id = $1
              `, [Number(id)]);

              if (rows && rows.length) {
                const user = rows[0];
                if (currentUserId) {
                  const { rows: existsRows } = await sql`SELECT 1 FROM Follows WHERE follower_id = ${currentUserId} AND following_id = ${id} LIMIT 1`;
                  user.is_following = existsRows.length > 0;
                } else {
                  user.is_following = false;
                }
                rewriteUrlsInObject(user);
                const fresh = { data: user };
                await cache.set(cacheKey, fresh, 60);
                try { localCache.set(cacheKey, fresh, 30); } catch { /* best-effort: ignore */ }
                console.info('user: background refreshed user get', cacheKey);
              }
            } catch { /* ignore */ }
          })();

          console.log('user: serving stale local get due to slow redis', cacheKey);
          return res.status(200).json(stale);
        }
      }

      const payload = await cache.fetchOrSet(cacheKey, async () => {
        const { rows } = await sql.query(`
          SELECT ${getFields},
            (SELECT COUNT(*) FROM Follows f WHERE f.following_id = Users.id)::int AS followers_count,
            (SELECT COUNT(*) FROM Follows f WHERE f.follower_id = Users.id)::int AS following_count
          FROM Users
          WHERE id = $1
        `, [Number(id)]);

        if (rows.length === 0) return null;

        const user = rows[0];
        if (currentUserId) {
          const { rows: existsRows } = await sql`SELECT 1 FROM Follows WHERE follower_id = ${currentUserId} AND following_id = ${id} LIMIT 1`;
          user.is_following = existsRows.length > 0;
        } else {
          user.is_following = false;
        }
        rewriteUrlsInObject(user);
        return { data: user };
      });
      if (!payload) return res.status(404).json({ error: 'User not found' });
      normalizeUserDetailPayload(payload);
      try { localCache.set(cacheKey, payload, 30); } catch { /* best-effort: ignore */ }
      return res.status(200).json(payload);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'follow') {
    // POST /api/v2/user?action=follow
    if (req.method !== 'POST') return res.status(405).end();


    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: 'Unauthorized' });

    const token = authHeader.split(' ')[1];
    let user;
    try {
      user = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }

    // Allow any authenticated user to follow/unfollow others.
    const followerId = user.id;
    const { userId, action: followAction } = req.body;
    if (!userId || !followAction) {
      return res.status(400).json({ error: 'User ID and action are required' });
    }

    try {
      if (followAction === 'follow') {
        await sql`
          INSERT INTO Follows (follower_id, following_id)
          VALUES (${followerId}, ${userId})
          ON CONFLICT DO NOTHING
        `;
      } else if (followAction === 'unfollow') {
        await sql`
          DELETE FROM Follows
          WHERE follower_id = ${followerId} AND following_id = ${userId}
        `;
      } else {
        return res.status(400).json({ error: 'Invalid action' });
      }

      // Return updated counts and relation state to help frontend update UI
      const { rows: followerCountRows } = await sql`SELECT COUNT(*) as count FROM Follows WHERE following_id = ${userId}`;
      const followers_count = parseInt(followerCountRows[0].count, 10) || 0;
      const { rows: followingCountRows } = await sql`SELECT COUNT(*) as count FROM Follows WHERE follower_id = ${userId}`;
      const following_count = parseInt(followingCountRows[0].count, 10) || 0;
      const { rows: isFollowingRows } = await sql`SELECT 1 FROM Follows WHERE follower_id = ${followerId} AND following_id = ${userId} LIMIT 1`;
      const is_following = isFollowingRows.length > 0;

      // Invalidate caches for both affected users and user lists
      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern('users:list:*');
        await cache.invalidatePattern(`users:detail:${userId}:*`);
        await cache.invalidatePattern(`users:get:${userId}:*`);
        await cache.invalidatePattern(`users:detail:${followerId}:*`);
        await cache.invalidatePattern(`users:get:${followerId}:*`);
        try { localCache.delPrefix('users:'); } catch { /* best-effort: ignore */ }
      } catch (e) { console.warn('Cache invalidate after follow/unfollow failed', e && e.message ? e.message : e); }

      return res.status(200).json({ message: 'Success', followers_count, following_count, is_following });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Database error' });
    }
  }

  // GET followers list: /api/v2/user?action=followers&id=123
  if (action === 'followers') {
    if (req.method !== 'GET') return res.status(405).end();
    if (!id) return res.status(400).json({ error: 'User ID required' });

    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 200);
    const offset = (page - 1) * limit;

    // current user to determine is_following field
    let currentUserId = null;
    try {
      const authHeader = req.headers.authorization;
      if (authHeader) {
        const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        currentUserId = decoded && decoded.id ? decoded.id : null;
      }
    } catch { /* ignore */ }

    try {
      const totalRes = await sql`SELECT COUNT(*) as count FROM Follows WHERE following_id = ${id}`;
      const total = parseInt(totalRes.rows[0].count, 10) || 0;

      const { rows } = await sql`
        SELECT u.id, u.username, u.avatar_url, u.bio, u.created_at, f.created_at as followed_at,
          (SELECT COUNT(*) FROM Follows ff WHERE ff.following_id = u.id)::int AS followers_count,
          (SELECT COUNT(*) FROM Follows ff WHERE ff.follower_id = u.id)::int AS following_count
        FROM Follows f
        JOIN Users u ON u.id = f.follower_id
        WHERE f.following_id = ${id}
        ORDER BY f.created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;

      if (currentUserId && rows.length > 0) {
        const ids = rows.map(r => r.id);
        const eRes = await sql.query(`SELECT following_id FROM Follows WHERE follower_id = $1 AND following_id = ANY($2::int[])`, [currentUserId, ids]);
        const set = new Set(eRes.rows.map(r => r.following_id));
        rows.forEach(r => { r.is_following = set.has(r.id); });
      } else {
        rows.forEach(r => { r.is_following = false; });
      }

      rows.forEach(rewriteUrlsInObject);
      return res.status(200).json({ data: rows, page, limit, total });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Database error' });
    }
  }

  // GET following list: /api/v2/user?action=following&id=123
  if (action === 'following') {
    if (req.method !== 'GET') return res.status(405).end();
    if (!id) return res.status(400).json({ error: 'User ID required' });

    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 200);
    const offset = (page - 1) * limit;

    let currentUserId = null;
    try {
      const authHeader = req.headers.authorization;
      if (authHeader) {
        const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        currentUserId = decoded && decoded.id ? decoded.id : null;
      }
} catch { /* ignore */ }

    try {
      const totalRes = await sql`SELECT COUNT(*) as count FROM Follows WHERE follower_id = ${id}`;
      const total = parseInt(totalRes.rows[0].count, 10) || 0;

      const { rows } = await sql`
        SELECT u.id, u.username, u.avatar_url, u.bio, u.created_at, f.created_at as followed_at,
          (SELECT COUNT(*) FROM Follows ff WHERE ff.following_id = u.id)::int AS followers_count,
          (SELECT COUNT(*) FROM Follows ff WHERE ff.follower_id = u.id)::int AS following_count
        FROM Follows f
        JOIN Users u ON u.id = f.following_id
        WHERE f.follower_id = ${id}
        ORDER BY f.created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;

      if (currentUserId && rows.length > 0) {
        const ids = rows.map(r => r.id);
        const eRes = await sql.query(`SELECT following_id FROM Follows WHERE follower_id = $1 AND following_id = ANY($2::int[])`, [currentUserId, ids]);
        const set = new Set(eRes.rows.map(r => r.following_id));
        rows.forEach(r => { r.is_following = set.has(r.id); });
      } else {
        rows.forEach(r => { r.is_following = false; });
      }

      rows.forEach(rewriteUrlsInObject);
      return res.status(200).json({ data: rows, page, limit, total });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Database error' });
    }
  }
  return res.status(404).json({ error: 'Invalid action' });
}
