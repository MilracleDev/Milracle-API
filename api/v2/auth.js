import { sql } from '../_utils/db.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { JWT_SECRET, MILKLOUD_CONFIG, FRONTEND_ORIGIN, GITHUB_CONFIG } from '../_utils/config.js';
import { sendVerificationEmail, sendResetPasswordEmail, isEmailConfigured } from '../_utils/email.js';
import { validateStrictEmail, validateLoginIdentifier } from '../_utils/emailValidation.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import redis from '../_utils/redis.js';
import { applyCors } from '../_utils/http.js';

// Polyfill fetch for older Node versions if necessary (though Node 18+ has it)
const _fetch = typeof fetch !== 'undefined' ? fetch : async () => { throw new Error('fetch is not defined in this environment'); };

// --- Refresh Token Helpers ---

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function insertRefreshToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000); // 90 days
  await sql`INSERT INTO RefreshTokens (token_hash, user_id, expires_at) VALUES (${tokenHash}, ${userId}, ${expiresAt})`;
  return token;
}

// --- Best-effort refresh token persistence (Serverless-safe) ---
//
// In Vercel Serverless, the second DB call (INSERT into RefreshTokens) can fail
// due to cold-start connection setup exhaustion / statement timeout / missing
// table. The refresh token is NOT on the critical path of login (the frontend
// only consumes the 7d JWT; the refresh token is for the HttpOnly cookie /
// mobile WebView / future use), so we must never let this write turn a 200
// login into a 500.
const REFRESH_TOKEN_TIMEOUT_MS = 5000;

function isProdEnv() {
  return typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production';
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || 'operation'} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeout
  ]);
}

// Mirror of scripts/migrations/19-create-refresh-tokens.js — used for self-healing
// in case production has not run the migration yet.
async function ensureRefreshTokensTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS RefreshTokens (
      id SERIAL PRIMARY KEY,
      token_hash VARCHAR(64) UNIQUE NOT NULL,
      user_id INTEGER NOT NULL REFERENCES Users(id) ON DELETE CASCADE,
      expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON RefreshTokens(user_id)`;
}

function isMissingTableError(err) {
  if (!err) return false;
  if (err.code === '42P01') return true; // Postgres: undefined_table
  const msg = String(err.message || err);
  return /relation\s+"?RefreshTokens"?\s+does not exist/i.test(msg)
      || /table\s+"?RefreshTokens"?\s+does not exist/i.test(msg);
}

// Best-effort refresh token issuance. Never throws: on any failure (timeout,
// connection pool exhaustion, missing table, ...) it logs the full error and
// returns null. Callers must treat null as "no refresh token this round" and
// keep the JWT login flowing.
async function safeIssueRefreshToken(userId) {
  let token = null;
  try {
    // Attempt 1
    try {
      token = await withTimeout(insertRefreshToken(userId), REFRESH_TOKEN_TIMEOUT_MS, 'refresh token insert');
      return token;
    } catch (err1) {
      console.warn('[safeIssueRefreshToken] first insert failed, retrying:',
        err1 && err1.message ? err1.message : err1);
      // Self-heal only when the table is actually missing (migration 19 not run).
      // For transient errors (pool exhaustion / timeout) we must NOT issue DDL;
      // just retry the INSERT once.
      if (isMissingTableError(err1)) {
        try {
          await withTimeout(ensureRefreshTokensTable(), REFRESH_TOKEN_TIMEOUT_MS, 'ensure RefreshTokens table');
        } catch (errTable) {
          console.warn('[safeIssueRefreshToken] ensure RefreshTokens table failed:',
            errTable && errTable.message ? errTable.message : errTable);
        }
      }
      // Attempt 2 (single retry)
      token = await withTimeout(insertRefreshToken(userId), REFRESH_TOKEN_TIMEOUT_MS, 'refresh token insert (retry)');
      return token;
    }
  } catch (finalErr) {
    console.error('[safeIssueRefreshToken] giving up; refresh token will be omitted this round:', finalErr);
    return null;
  }
}

// --- Unified error response ---
// Full error object is always logged server-side. In production we never echo
// internal error.message back to the client; in development (NODE_ENV !==
// 'production') we keep the original message to ease debugging. The client
// reads `data.error` as a string, so we keep that contract.
function sendError(res, error, { status = 500, publicMessage = '服务器内部错误，请稍后重试', code = 'internal_error' } = {}) {
  console.error(error);
  const body = { error: publicMessage, code };
  if (!isProdEnv() && error && typeof error.message === 'string') {
    body.error = error.message;
  }
  return res.status(status).json(body);
}

// User-facing 4xx responses. `message` is a hardcoded, safe string (never an
// internal error.message), so we always attach a machine-readable `code` and
// keep `error` a string the frontend can match on.
function sendClientError(res, status, message, code) {
  return res.status(status).json({ error: message, code });
}

// Upstream (e.g. Milkloud) non-JSON response. In production we never echo the
// upstream raw body back to the client; in development we attach status/body
// to ease debugging.
function sendUpstreamParseError(res, message, code, upstreamStatus, upstreamBody) {
  const body = { error: message, code };
  if (!isProdEnv()) {
    body.status = upstreamStatus;
    body.body = upstreamBody;
  }
  return res.status(502).json(body);
}

function buildCookieString(name, value, maxAge, host) {
  const parts = [`${name}=${value}`, `Max-Age=${maxAge}`, 'HttpOnly', 'Path=/', 'SameSite=Lax'];
  if (host && !host.includes('localhost') && !host.includes('127.0.0.1')) parts.push('Secure');
  return parts.join('; ');
}

function parseCookies(req) {
  const cookies = {};
  if (req.headers.cookie) {
    for (const part of req.headers.cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return cookies;
}

function normalizeMilkloudAvatarUrl(picture) {
  if (!picture || typeof picture !== 'string') return null;
  const value = picture.trim();
  if (!value || /^(?:data|blob|javascript):/i.test(value)) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;

  const base = new URL(MILKLOUD_CONFIG.userinfoUrl);
  if (value.startsWith('/')) return `${base.origin}${value}`;
  return new URL(value, `${base.origin}/`).toString();
}

function isDefaultAvatarUrl(avatarUrl) {
  if (!avatarUrl || typeof avatarUrl !== 'string') return true;
  return avatarUrl === '/avatar.png' || avatarUrl.endsWith('/avatar.png');
}

function isMilkloudAvatarUrl(avatarUrl) {
  if (!avatarUrl || typeof avatarUrl !== 'string' || !/^https?:\/\//i.test(avatarUrl)) return false;
  try {
    const milkloudHost = new URL(MILKLOUD_CONFIG.userinfoUrl).host;
    const parsed = new URL(avatarUrl);
    return parsed.host === milkloudHost;
  } catch {
    return false;
  }
}

function shouldSyncMilkloudAvatar(currentAvatarUrl, nextAvatarUrl) {
  if (!nextAvatarUrl) return false;
  if (currentAvatarUrl === nextAvatarUrl) return false;
  return isDefaultAvatarUrl(currentAvatarUrl) || isMilkloudAvatarUrl(currentAvatarUrl);
}

// Handle all auth-related endpoints: /api/v2/auth?action=login|register|verify|reset-password
export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  let { action } = req.query;
  // Sometimes clients accidentally append additional query strings into the action
  // e.g. action=list?sort=...  — normalize to just the action token so handlers match.
  if (typeof action === 'string' && action.includes('?')) {
    action = action.split('?')[0];
  }

  // Parse JSON body if needed
  if (!req.body) {
    const ct = req.headers['content-type'] || '';
    if (ct.includes('application/json')) {
      let body = '';
      await new Promise((resolve) => {
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', () => {
          try {
            req.body = body ? JSON.parse(body) : {};
          } catch {
            req.body = {};
          }
          resolve();
        });
      });
    } else if (ct.includes('application/x-www-form-urlencoded')) {
      let body = '';
      await new Promise((resolve) => {
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', () => {
          try {
            const params = new URLSearchParams(body);
            req.body = Object.fromEntries(params.entries());
          } catch {
            req.body = {};
          }
          resolve();
        });
      });
    } else {
      // For multipart/form-data or when content-type is missing, attempt best-effort: default to empty object
      req.body = req.body || {};
    }
  }

  if (action === 'login') {
    if (req.method !== 'POST') return res.status(405).end();

    const { login, password } = req.body;

    if (!login || !password) {
      return sendClientError(res, 400, 'Login and password are required', 'invalid_request');
    }

    const loginCheck = validateLoginIdentifier(login);
    if (!loginCheck.ok) {
      return sendClientError(res, 400, loginCheck.error, loginCheck.code);
    }

    try {
      const { rows } = loginCheck.isEmail
        ? await sql`SELECT * FROM Users WHERE LOWER(TRIM(email)) = ${loginCheck.normalizedEmail}`
        : await sql`SELECT * FROM Users WHERE username = ${loginCheck.value} OR LOWER(TRIM(email)) = ${loginCheck.normalizedEmail}`;

      if (rows.length === 0) {
        return sendClientError(res, 401, 'Invalid credentials', 'invalid_credentials');
      }

      const user = rows[0];
      const canonicalUserEmail = String(user.email || '').trim().toLowerCase();

      // Check if user is banned
      if (user.status === 'banned') {
        return sendClientError(res, 403, '您的账号已被封禁，无法登录', 'account_banned');
      }

      // If user is not active (e.g., pending verification), require activation first.
      // 先校验密码再发码（不知道密码的人不能借登录接口触发邮件），并叠加 30s 限流防轰炸。
      if (user.status !== 'active') {
        let pendingPwdOk = false;
        try {
          pendingPwdOk = await bcrypt.compare(password, user.password_hash);
        } catch (bcryptErr) {
          return sendError(res, bcryptErr, { status: 500, publicMessage: '登录校验失败，请稍后重试', code: 'password_compare_failed' });
        }
        if (!pendingPwdOk) {
          return sendClientError(res, 401, 'Invalid credentials', 'invalid_credentials');
        }

        const rlKey = redis.key(`login_activate_rl:${canonicalUserEmail}`);
        try {
          const ok = await redis.set(rlKey, '1', 'EX', 30, 'NX');
          if (!ok) {
            return sendClientError(res, 429, '操作过于频繁，请 30 秒后再试', 'rate_limited');
          }
        } catch (e) {
          console.warn('Rate limiter (login activate) failed, allowing request', e && e.message ? e.message : e);
        }

        try {
          const code = Math.floor(100000 + Math.random() * 900000).toString();
          const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
          await sql`
            INSERT INTO VerificationCodes (email, code, expires_at)
            VALUES (${canonicalUserEmail}, ${code}, ${expiresAt})
            ON CONFLICT (email)
            DO UPDATE SET code = ${code}, expires_at = ${expiresAt}
          `;
          try { await redis.set(redis.key(`verify:${canonicalUserEmail}`), String(code), 'EX', 600); } catch (e) { console.warn('Failed to set verify code in Redis for login activation', e && e.message ? e.message : e); }
          if (isEmailConfigured()) await sendVerificationEmail(canonicalUserEmail, code);
        } catch (e) {
          try { await redis.del(rlKey); } catch { /* best-effort */ }
          console.warn('Failed to send activation code on login for pending user', e && e.message ? e.message : e);
        }
        return sendClientError(res, 403, 'Email not verified. Verification code has been sent.', 'email_unverified');
      }

      let isMatch;
      try {
        isMatch = await bcrypt.compare(password, user.password_hash);
      } catch (bcryptErr) {
        return sendError(res, bcryptErr, { status: 500, publicMessage: '登录校验失败，请稍后重试', code: 'password_compare_failed' });
      }
      if (!isMatch) {
        return sendClientError(res, 401, 'Invalid credentials', 'invalid_credentials');
      }

      const token = jwt.sign(
        { id: user.id, username: user.username, email: user.email, role: user.role },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      // Best-effort refresh token persistence. Must never 500 the login:
      // if DB is slow/down/table missing, we still issue the JWT and skip
      // the refresh cookie. Frontend only uses the access token anyway.
      const refreshToken = await safeIssueRefreshToken(user.id);
      const setCookies = [
        buildCookieString('token', token, 7 * 24 * 60 * 60, req.headers.host)
      ];
      if (refreshToken) {
        setCookies.push(buildCookieString('refreshToken', refreshToken, 90 * 24 * 60 * 60, req.headers.host));
      }
      res.setHeader('Set-Cookie', setCookies);

      const userResp = {
        id: user.id,
        username: user.username,
        email: user.email,
        avatar_url: user.avatar_url,
        role: user.role,
        milkloud_id: user.milkloud_id,
        github_id: user.github_id,
        github_username: user.github_username
      };
      rewriteUrlsInObject(userResp);
      return res.status(200).json({ token, refreshToken, user: userResp });
    } catch (error) {
      return sendError(res, error, { status: 500, publicMessage: '登录失败，请稍后重试', code: 'login_failed' });
    }
  }

  if (action === 'logout') {
    if (req.method !== 'POST') return res.status(405).end();
    const cookies = parseCookies(req);
    const refreshTokenToRevoke = req.body?.refreshToken || cookies.refreshToken;
    if (refreshTokenToRevoke) {
      try {
        await sql`DELETE FROM RefreshTokens WHERE token_hash = ${hashToken(refreshTokenToRevoke)}`;
      } catch (e) {
        console.warn('Failed to revoke refresh token on logout:', e && e.message ? e.message : e);
      }
    }
    res.setHeader('Set-Cookie', [
      buildCookieString('token', '', 0, req.headers.host),
      buildCookieString('refreshToken', '', 0, req.headers.host)
    ]);
    return res.status(200).json({ message: 'Logged out' });
  }

  if (action === 'refresh') {
    if (req.method !== 'POST') return res.status(405).end();
    const cookies = parseCookies(req);
    const incomingToken = req.body?.refreshToken || cookies.refreshToken;
    if (!incomingToken) return sendClientError(res, 400, 'refreshToken is required', 'invalid_request');

    try {
      const tokenHash = hashToken(incomingToken);
      // 原子消费：删除即校验。并发使用同一 refreshToken 时，第二个请求将拿到 0 行而被拒，
      // 消除「SELECT 校验 → DELETE 轮换」窗口期的重复使用。
      const { rows } = await sql`
        DELETE FROM RefreshTokens
        WHERE token_hash = ${tokenHash} AND expires_at > NOW()
        RETURNING user_id, expires_at
      `;

      if (rows.length === 0) return sendClientError(res, 401, 'Invalid or expired refresh token', 'invalid_refresh_token');

      const consumed = rows[0];
      const { rows: userRows } = await sql`
        SELECT id, username, email, role, status FROM Users WHERE id = ${consumed.user_id}
      `;
      if (userRows.length === 0) return sendClientError(res, 401, 'Invalid or expired refresh token', 'invalid_refresh_token');

      const row = {
        user_id: consumed.user_id,
        username: userRows[0].username,
        email: userRows[0].email,
        role: userRows[0].role,
        status: userRows[0].status,
      };
      if (row.status === 'banned') return sendClientError(res, 403, '账号已被封禁', 'account_banned');

      // Rotate: old token already consumed above. The new refresh-token
      // write is best-effort: if it fails we still return a fresh 7d access
      // token (refreshToken: null) rather than 500-ing the rotation.
      const newRefreshToken = await safeIssueRefreshToken(row.user_id);
      const newToken = jwt.sign(
        { id: row.user_id, username: row.username, email: row.email, role: row.role },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      const setCookies = [
        buildCookieString('token', newToken, 7 * 24 * 60 * 60, req.headers.host)
      ];
      if (newRefreshToken) {
        setCookies.push(buildCookieString('refreshToken', newRefreshToken, 90 * 24 * 60 * 60, req.headers.host));
      }
      res.setHeader('Set-Cookie', setCookies);
      return res.status(200).json({ token: newToken, refreshToken: newRefreshToken });
    } catch (error) {
      return sendError(res, error, { status: 500, publicMessage: '刷新登录态失败，请重新登录', code: 'refresh_failed' });
    }
  }

  if (action === 'register') {
    if (req.method !== 'POST') return res.status(405).end();

    const { email: rawEmail, username: rawUsername, password } = req.body;

    if (!rawEmail || !rawUsername || !password) {
      return sendClientError(res, 400, 'All fields are required', 'invalid_request');
    }

    const emailCheck = validateStrictEmail(rawEmail);
    if (!emailCheck.ok) {
      return sendClientError(res, 400, emailCheck.error, emailCheck.code);
    }
    const email = emailCheck.email;

    if (typeof rawUsername !== 'string' || !rawUsername.trim()) {
      return sendClientError(res, 400, '用户名不能为空', 'invalid_username');
    }
    const username = rawUsername.trim();

    if (isProdEnv() && !isEmailConfigured()) {
      console.error('[auth:register] SMTP not configured in production; rejecting registration.');
      return sendClientError(res, 503, '邮件服务暂不可用，请稍后再试或联系管理员', 'email_service_unavailable');
    }

    try {
      const { rows: existing } = await sql`
        SELECT * FROM Users WHERE LOWER(TRIM(email)) = ${email} OR username = ${username}
      `;

      if (existing.length > 0) {
        // If already exists and is pending, resend verification code; otherwise reject
        const ex = existing[0];
        if (ex.status === 'pending' && String(ex.email || '').trim().toLowerCase() === email) {
          try {
            const code = Math.floor(100000 + Math.random() * 900000).toString();
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
            await sql`
              INSERT INTO VerificationCodes (email, code, expires_at)
              VALUES (${email}, ${code}, ${expiresAt})
              ON CONFLICT (email)
              DO UPDATE SET code = ${code}, expires_at = ${expiresAt}
            `;
            try { await Promise.race([redis.set(redis.key(`verify:${email}`), String(code), 'EX', 600), new Promise((_, rej) => setTimeout(() => rej(new Error('redis.set timeout')), 3000))]); } catch (e) { console.warn('Failed to set verification code in Redis (resend)', e && e.message ? e.message : e); }

            let sendInfo = null;
            try {
              if (!isEmailConfigured()) {
                console.warn('Email not configured; skipping sending verification email.');
                sendInfo = { ok: false, skipped: true, message: 'SMTP not configured' };
              } else {
                sendInfo = await sendVerificationEmail(email, code);
              }
            } catch (e) {
              console.error('Failed to resend verification email for existing pending user:', e && e.message ? e.message : e);
              return sendClientError(res, 500, '验证码邮件发送失败，请稍后重试', 'email_send_failed');
            }

            const resp = { message: 'User already registered and pending verification. Verification code resent.' };
            if (!isProdEnv()) {
              resp.code = code;
              if (sendInfo && sendInfo.messageId) resp.messageId = sendInfo.messageId;
              if (sendInfo && sendInfo.response) resp.response = sendInfo.response;
            }
            return res.status(200).json(resp);
          } catch (e) {
            console.error('Failed to handle existing pending user on register:', e && e.message ? e.message : e);
            return res.status(500).json({ error: 'Internal error', code: 'register_failed' });
          }
        }

        return sendClientError(res, 400, 'Email or username already exists', 'email_or_username_taken');
      }

      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(password, salt);

      // Create user with pending status. We will attempt to send verification email
      // and only return success if sending succeeds; if sending fails, remove user.
      const { rows } = await sql`
        INSERT INTO Users (email, username, password_hash, status)
        VALUES (${email}, ${username}, ${passwordHash}, 'pending')
        RETURNING id, username, email, avatar_url, role, status
      `;

      // Generate and persist verification code (unified 10-minute TTL across DB and Redis)
      const code = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await sql`
        INSERT INTO VerificationCodes (email, code, expires_at)
        VALUES (${email}, ${code}, ${expiresAt})
        ON CONFLICT (email)
        DO UPDATE SET code = ${code}, expires_at = ${expiresAt}
      `;

      try { await Promise.race([redis.set(redis.key(`verify:${email}`), String(code), 'EX', 600), new Promise((_, rej) => setTimeout(() => rej(new Error('redis.set timeout')), 3000))]); } catch (e) { console.warn('Failed to set verification code in Redis (register)', e && e.message ? e.message : e); }

      let sendInfo = null;
      try {
        if (!isEmailConfigured()) {
          console.warn('Email not configured; skipping sending verification email.');
          sendInfo = { ok: false, skipped: true, message: 'SMTP not configured' };
        } else {
          sendInfo = await sendVerificationEmail(email, code);
        }
      } catch (e) {
        console.error('Failed to send verification email during register; removing created user:', e && e.message ? e.message : e);
        try { await sql`DELETE FROM Users WHERE email = ${email}`; } catch (err) { console.warn('Failed to delete user after failed verification send', err && err.message ? err.message : err); }
        return sendClientError(res, 500, '验证码邮件发送失败，请稍后重试', 'email_send_failed');
      }

      const userResp = { ...rows[0] };
      rewriteUrlsInObject(userResp);

      const resp = { message: 'Registration successful. Verification email sent.', user: userResp };
      if (!isProdEnv()) {
        resp.code = code;
        if (sendInfo && sendInfo.messageId) resp.messageId = sendInfo.messageId;
        if (sendInfo && sendInfo.response) resp.response = sendInfo.response;
      }

      return res.status(201).json(resp);
    } catch (error) {
      return sendError(res, error, { status: 500, publicMessage: '注册失败，请稍后重试', code: 'register_failed' });
    }
  }

  if (action === 'verify') {
    if (req.method !== 'POST') return res.status(405).end();

    const emailCheck = validateStrictEmail(req.body?.email);
    if (!emailCheck.ok) {
      return sendClientError(res, 400, emailCheck.error, emailCheck.code);
    }
    const email = emailCheck.email;

    if (isProdEnv() && !isEmailConfigured()) {
      console.error('[auth:verify] SMTP not configured in production.');
      return sendClientError(res, 503, '邮件服务暂不可用，请稍后再试或联系管理员', 'email_service_unavailable');
    }

    const rlKey = redis.key(`verify_rl:${email}`);
    try {
      // Rate limit: once per 30 seconds per normalized email
      try {
        const ok = await redis.set(rlKey, '1', 'EX', 30, 'NX');
        if (!ok) return sendClientError(res, 429, '操作过于频繁，请 30 秒后再试', 'rate_limited');
      } catch (e) {
        console.warn('Rate limiter (verify) check failed, allowing request by default', e && e.message ? e.message : e);
      }

      const code = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await sql`
        INSERT INTO VerificationCodes (email, code, expires_at)
        VALUES (${email}, ${code}, ${expiresAt})
        ON CONFLICT (email)
        DO UPDATE SET code = ${code}, expires_at = ${expiresAt}
      `;

      // Unified 10-minute TTL in Redis and Postgres
      try {
        await Promise.race([redis.set(redis.key(`verify:${email}`), String(code), 'EX', 600), new Promise((_, rej) => setTimeout(() => rej(new Error('redis.set timeout')), 3000))]);
      } catch (e) {
        console.warn('Failed to set verification code in Redis', e && e.message ? e.message : e);
      }

      if (!isProdEnv()) console.log(`Verification code for ${email}: ${code}`);

      let sendInfo = null;
      if (!isEmailConfigured()) {
        console.warn('Email not configured; skipping sending verification email.');
        sendInfo = { ok: false, skipped: true, message: 'SMTP not configured' };
      } else {
        try {
          sendInfo = await sendVerificationEmail(email, code);
          console.info('Verification email sent:', sendInfo && (sendInfo.messageId || sendInfo.response || sendInfo));
        } catch (e) {
          console.error('Failed to send verification email:', e && e.message ? e.message : e);
          try { await redis.del(rlKey); } catch { /* release rate-limit on SMTP failure */ }
          return sendClientError(res, 500, '验证码邮件发送失败，请稍后重试', 'email_send_failed');
        }
      }

      const resp = { message: 'Verification code sent' };
      if (!isProdEnv()) {
        resp.code = code;
        if (sendInfo && sendInfo.messageId) resp.messageId = sendInfo.messageId;
        if (sendInfo && sendInfo.response) resp.response = sendInfo.response;
        if (sendInfo && sendInfo.skipped) resp.skipped = sendInfo.skipped;
      }
      if (!isEmailConfigured()) {
        resp.warning = 'SMTP not configured, email sending was skipped. Use .env.local or set EMAIL_* env vars in production.';
      }
      return res.status(200).json(resp);
    } catch (error) {
      try { await redis.del(rlKey); } catch { /* best-effort */ }
      return sendError(res, error, { status: 500, publicMessage: '发送验证码失败，请稍后重试', code: 'verify_failed' });
    }
  }

  if (action === 'reset-password') {
    if (req.method !== 'POST') return res.status(405).end();

    const { email: rawEmail, code, newPassword } = req.body;

    const emailCheck = validateStrictEmail(rawEmail);
    if (!emailCheck.ok) {
      return sendClientError(res, 400, emailCheck.error, emailCheck.code);
    }
    const email = emailCheck.email;

    try {
      // Mode A: send reset code (single-action flow, replaces old forgot-password)
      if (!code && !newPassword) {
        if (isProdEnv() && !isEmailConfigured()) {
          console.error('[auth:reset-password] SMTP not configured in production.');
          return sendClientError(res, 503, '邮件服务暂不可用，请稍后再试或联系管理员', 'email_service_unavailable');
        }

        // 限流前移：先限流再查库，避免接口被当免费邮件通道打
        const rlKey = redis.key(`pwreset_rl:${email}`);
        try {
          const ok = await redis.set(rlKey, '1', 'EX', 30, 'NX');
          if (!ok) return sendClientError(res, 429, '操作过于频繁，请 30 秒后再试', 'rate_limited');
        } catch (e) {
          console.warn('Rate limiter (pwreset) check failed, allowing request by default', e && e.message ? e.message : e);
        }

        // 不暴露邮箱是否存在：不存在时同样返回成功语义（只是不发邮件）；兼容旧库可能存在空格/大写邮箱
        const { rows } = await sql`SELECT id, email FROM Users WHERE LOWER(TRIM(email)) = ${email} LIMIT 1`;
        if (rows.length === 0) {
          return res.status(200).json({ message: 'If the account exists, a password reset code has been sent' });
        }

        const resetCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

        await sql`
          INSERT INTO PasswordResetCodes (email, code, expires_at)
          VALUES (${email}, ${resetCode}, ${expiresAt})
          ON CONFLICT (email)
          DO UPDATE SET code = ${resetCode}, expires_at = ${expiresAt}
        `;

        // Unified 10-minute TTL in Redis and Postgres
        try {
          await Promise.race([redis.set(redis.key(`pwreset:${email}`), String(resetCode), 'EX', 600), new Promise((_, rej) => setTimeout(() => rej(new Error('redis.set timeout')), 3000))]);
        } catch (e) {
          console.warn('Failed to set password reset code in Redis', e && e.message ? e.message : e);
        }

        if (!isProdEnv()) console.log(`Password reset code for ${email}: ${resetCode}`);

        let sendInfo = null;
        if (!isEmailConfigured()) {
          console.warn('Email not configured; skipping sending password reset email.');
          sendInfo = { ok: false, skipped: true, message: 'SMTP not configured' };
        } else {
          try {
            sendInfo = await sendResetPasswordEmail(email, resetCode);
            console.info('Password reset email sent:', sendInfo && (sendInfo.messageId || sendInfo.response || sendInfo));
          } catch (e) {
            console.error('Failed to send password reset email (timed/errored):', e && e.message ? e.message : e);
            try { await redis.del(rlKey); } catch { /* release rate limit so user can retry */ }
            return sendClientError(res, 500, '密码重置邮件发送失败，请稍后重试', 'email_send_failed');
          }
        }

        const resp = { message: 'Password reset code sent' };
        if (!isProdEnv()) {
          resp.code = resetCode;
          if (sendInfo && sendInfo.messageId) resp.messageId = sendInfo.messageId;
          if (sendInfo && sendInfo.response) resp.response = sendInfo.response;
          if (sendInfo && sendInfo.skipped) resp.skipped = sendInfo.skipped;
        }
        return res.status(200).json(resp);
      }

      // Mode B: apply password reset
      const normalizedCode = String(code || '').trim();
      if (!normalizedCode || !newPassword) {
        return sendClientError(res, 400, 'code and newPassword are required to complete reset', 'invalid_request');
      }

      // 防爆破：同一邮箱 10 分钟窗口最多 10 次尝试（与换邮箱的 attempt 限制对齐）
      try {
        const attemptKey = redis.key(`pwreset_attempts:${email}`);
        const attempts = parseInt((await redis.get(attemptKey)) || '0', 10);
        if (attempts >= 10) {
          return sendClientError(res, 429, '尝试次数过多，请重新获取验证码', 'too_many_attempts');
        }
        await redis.set(attemptKey, String(attempts + 1), 'EX', 600);
      } catch (e) {
        console.warn('Attempt limiter (pwreset) failed, allowing request', e && e.message ? e.message : e);
      }

      // Prefer Redis
      const redisKey = redis.key(`pwreset:${email}`);
      const cached = await redis.get(redisKey);
      let valid = false;

      if (cached && String(cached) === normalizedCode) {
        valid = true;
        await redis.del(redisKey);
        try { await sql`DELETE FROM PasswordResetCodes WHERE LOWER(TRIM(email)) = ${email}`; } catch (e) { console.warn('Failed to delete pwreset from DB after Redis hit', e && e.message ? e.message : e); }
      } else {
        const { rows: codes } = await sql`
          SELECT * FROM PasswordResetCodes
          WHERE LOWER(TRIM(email)) = ${email} AND code = ${normalizedCode} AND expires_at > NOW()
        `;
        if (codes.length > 0) {
          valid = true;
          await sql`DELETE FROM PasswordResetCodes WHERE LOWER(TRIM(email)) = ${email}`;
        }
      }

      if (!valid) return sendClientError(res, 400, 'Invalid or expired reset code', 'invalid_code');

      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(newPassword, salt);

      await sql`UPDATE Users SET password_hash = ${passwordHash} WHERE LOWER(TRIM(email)) = ${email}`;

      try { await redis.del(redis.key(`pwreset_attempts:${email}`)); } catch { /* best-effort */ }

      return res.status(200).json({ message: 'Password reset successful' });
    } catch (error) {
      return sendError(res, error, { status: 500, publicMessage: '密码重置失败，请稍后重试', code: 'reset_password_failed' });
    }
  }

  if (action === 'oauth-authorize') {
    const { client_id, redirect_uri, response_type, code_challenge, code_challenge_method, state } = req.query;

    if (response_type !== 'code') {
      return res.status(400).json({ error: 'Only response_type=code is supported' });
    }

    if (!code_challenge || code_challenge_method !== 'S256') {
      return res.status(400).json({ error: 'PKCE with S256 is required' });
    }

    try {
      const { rows: clients } = await sql`SELECT * FROM OAuthClients WHERE client_id = ${client_id}`;
      if (clients.length === 0) {
        return res.status(400).json({ error: 'Invalid client_id' });
      }

      const client = clients[0];
      const allowedUris = client.redirect_uris.split(',');
      if (!allowedUris.includes(redirect_uri)) {
        return res.status(400).json({ error: 'Invalid redirect_uri' });
      }

      // Check if user is logged in (via cookie or Authorization header)
      let user;
      try {
        const { verifyToken } = await import('../_utils/auth.js');
        user = verifyToken(req);
      } catch {
        // Not logged in: the API now lives on its own origin, so redirect to the
        // frontend login page (a relative redirect would 404 on the API domain).
        const selfOrigin = `https://${req.headers.host}`;
        const loginUrl = `${FRONTEND_ORIGIN}/login?return=${encodeURIComponent(selfOrigin + req.url)}`;
        return res.redirect(loginUrl);
      }

      // Generate authorization code
      const code = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

      await sql`
        INSERT INTO OAuthAuthorizationCodes (code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires_at)
        VALUES (${code}, ${client_id}, ${user.id}, ${redirect_uri}, ${code_challenge}, ${code_challenge_method}, ${expiresAt})
      `;

      const targetUrl = new URL(redirect_uri);
      targetUrl.searchParams.set('code', code);
      if (state) targetUrl.searchParams.set('state', state);

      return res.redirect(targetUrl.toString());
    } catch (error) {
      console.error('OAuth Authorize error:', error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'oauth-token') {
    if (req.method !== 'POST') return res.status(405).end();

    const { grant_type, code, redirect_uri, code_verifier, client_id } = req.body;

    if (grant_type !== 'authorization_code') {
      return res.status(400).json({ error: 'Only grant_type=authorization_code is supported' });
    }

    try {
      const { rows: codes } = await sql`
        SELECT * FROM OAuthAuthorizationCodes
        WHERE code = ${code} AND client_id = ${client_id} AND expires_at > NOW()
      `;

      if (codes.length === 0) {
        return res.status(400).json({ error: 'Invalid or expired authorization code' });
      }

      const authCode = codes[0];

      if (authCode.redirect_uri !== redirect_uri) {
        return res.status(400).json({ error: 'Invalid redirect_uri' });
      }

      // Verify PKCE code_verifier
      const hash = crypto.createHash('sha256').update(code_verifier).digest();
      const base64UrlChallenge = hash.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');

      if (base64UrlChallenge !== authCode.code_challenge) {
        return res.status(400).json({ error: 'Invalid code_verifier' });
      }

      // Delete the used code
      await sql`DELETE FROM OAuthAuthorizationCodes WHERE code = ${code}`;

      // Get user details to sign token
      const { rows: users } = await sql`SELECT * FROM Users WHERE id = ${authCode.user_id}`;
      if (users.length === 0) {
        return res.status(400).json({ error: 'User not found' });
      }
      const user = users[0];

      const token = jwt.sign(
        { id: user.id, username: user.username, email: user.email, role: user.role },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      return res.status(200).json({
        access_token: token,
        token_type: 'Bearer',
        expires_in: 7 * 24 * 60 * 60,
        user: {
          id: user.id,
          username: user.username,
          avatar_url: user.avatar_url
        }
      });
    } catch (error) {
      console.error('OAuth Token error:', error);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  if (action === 'milkloud-login') {
    const state = crypto.randomBytes(16).toString('hex');
    const authUrl = new URL(MILKLOUD_CONFIG.authUrl);
    authUrl.searchParams.set('client_id', MILKLOUD_CONFIG.clientId);
    authUrl.searchParams.set('redirect_uri', MILKLOUD_CONFIG.redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);

    // Persist the state server-side. The callback arrives as a cross-origin
    // request from the frontend, where cookies are not sent, so Redis is the
    // source of truth for state validation.
    try {
      await redis.set(redis.key(`milkloud:state:${state}`), '1', 'EX', 3600);
    } catch (e) {
      console.warn('Failed to persist Milkloud state in Redis:', e && e.message ? e.message : e);
    }
    // Cookie kept as a best-effort fallback for same-origin clients.
    res.setHeader('Set-Cookie', `milkloud_state=${state}; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax`);
    return res.redirect(authUrl.toString());
  }

  if (action === 'milkloud-callback') {
    const { code, state } = req.query;
    const cookies = req.headers.cookie ? Object.fromEntries(req.headers.cookie.split('; ').map(c => c.split('='))) : {};
    const savedState = cookies.milkloud_state;

    // Primary validation against Redis (single-use); the cookie is a fallback
    // for same-origin clients that still carry it.
    let stateValid = false;
    if (state) {
      const stateKey = redis.key(`milkloud:state:${state}`);
      try {
        stateValid = (await redis.get(stateKey)) !== null;
        if (stateValid) await redis.del(stateKey);
      } catch (e) {
        console.warn('Milkloud state lookup failed:', e && e.message ? e.message : e);
      }
    }
    if (!stateValid && state && savedState && state === savedState) stateValid = true;

    if (!stateValid) {
      return sendClientError(res, 400, 'Invalid state', 'invalid_oauth_state');
    }

    try {
      // 1. Exchange code for token
      // Use both Basic Auth and Body Params for maximum compatibility
      const authHeader = 'Basic ' + Buffer.from(`${MILKLOUD_CONFIG.clientId}:${MILKLOUD_CONFIG.clientSecret}`).toString('base64');

      const tokenParams = new URLSearchParams({
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: MILKLOUD_CONFIG.redirectUri,
        client_id: MILKLOUD_CONFIG.clientId,
        client_secret: MILKLOUD_CONFIG.clientSecret
      });

      console.log('Exchanging Milkloud code:', {
        url: MILKLOUD_CONFIG.tokenUrl,
        redirect_uri: MILKLOUD_CONFIG.redirectUri
      });

      const tokenResp = await _fetch(MILKLOUD_CONFIG.tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Authorization': authHeader,
          'Accept': 'application/json',
          'User-Agent': 'Milracle-Server/1.0'
        },
        body: tokenParams.toString()
      });

      const tokenText = await tokenResp.text();
      let tokenData;
      try {
        tokenData = JSON.parse(tokenText);
      } catch {
        console.error('Milkloud Token parsing failed. Status:', tokenResp.status, 'Body:', tokenText);
        return sendUpstreamParseError(res, 'Failed to parse token response from Milkloud', 'milkloud_token_parse_failed', tokenResp.status, tokenText);
      }

      if (!tokenData.access_token) {
        console.error('Milkloud token exchange detailed error:', tokenData);
        return res.status(400).json({
          error: 'Failed to get access token from Milkloud',
          detail: tokenData,
          context: {
            redirect_uri: MILKLOUD_CONFIG.redirectUri,
            has_secret: !!MILKLOUD_CONFIG.clientSecret
          }
        });
      }

      // 2. Get user info
      const rawUserResp = await _fetch(MILKLOUD_CONFIG.userinfoUrl, {
        headers: {
          'Authorization': `Bearer ${tokenData.access_token}`,
          'Accept': 'application/json',
          'User-Agent': 'Milracle-Server/1.0'
        }
      });

      const userinfoText = await rawUserResp.text();
      let userData;
      try {
        userData = JSON.parse(userinfoText);
      } catch {
        console.error('Milkloud Userinfo parsing failed. Status:', rawUserResp.status, 'Body:', userinfoText);
        return sendUpstreamParseError(res, 'Failed to parse userinfo from Milkloud', 'milkloud_userinfo_parse_failed', rawUserResp.status, userinfoText);
      }

      const email = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
      const milkloudId = userData.sub; // OIDC unique identifier
      const username = userData.preferred_username || userData.name || (email ? email.split('@')[0] : `user_${milkloudId}`);
      const avatarUrl = normalizeMilkloudAvatarUrl(userData.picture);

      // 3. Find or create user - check if user is already logged in for manual binding
      let currentUser = null;
      const authHeaderToken = req.headers.authorization;
      if (authHeaderToken && authHeaderToken.startsWith('Bearer ')) {
        try {
          const decoded = jwt.verify(authHeaderToken.split(' ')[1], JWT_SECRET);
          currentUser = decoded;
        } catch (e) { console.warn('Invalid token in Milkloud callback:', e.message); }
      }

      let user;
      if (currentUser) {
        // SCENARIO: Manual Binding while logged in
        // Check if this Milkloud ID is already bound to another account
        const { rows: collisions } = await sql`SELECT * FROM Users WHERE milkloud_id = ${milkloudId} AND id != ${currentUser.id}`;
        if (collisions.length > 0) return res.status(400).json({ error: '该 Milkloud 账号已被其他账户绑定' });

        const { rows: updated } = await sql`UPDATE Users SET milkloud_id = ${milkloudId} WHERE id = ${currentUser.id} RETURNING *`;
        user = updated[0];
      } else {
        // SCENARIO: Login/Registration flow
        let { rows: usersById } = await sql`SELECT * FROM Users WHERE milkloud_id = ${milkloudId}`;
        if (usersById.length > 0) {
          user = usersById[0];
        } else {
          let { rows: usersByEmail } = await sql`SELECT * FROM Users WHERE LOWER(TRIM(email)) = ${email}`;
          if (usersByEmail.length > 0) {
            user = usersByEmail[0];
            await sql`UPDATE Users SET milkloud_id = ${milkloudId} WHERE id = ${user.id}`;
          } else {
            const dummyPass = crypto.randomBytes(32).toString('hex');
            const salt = await bcrypt.genSalt(10);
            const hash = await bcrypt.hash(dummyPass, salt);

            let finalUsername = username;
            const { rows: existingUsernames } = await sql`SELECT id FROM Users WHERE username = ${finalUsername}`;
            if (existingUsernames.length > 0) {
              finalUsername = `${username}_${Math.floor(1000 + Math.random() * 9000)}`;
            }

            const { rows: newUsers } = await sql`
              INSERT INTO Users (email, username, password_hash, avatar_url, status, milkloud_id)
              VALUES (${email}, ${finalUsername}, ${hash}, ${avatarUrl || '/avatar.png'}, 'active', ${milkloudId})
              RETURNING *
            `;
            user = newUsers[0];
          }
        }
      }

      if (user.status === 'banned') {
        return res.status(403).json({ error: '您的账号已被封禁，无法登录' });
      }

      // Only sync Milkloud avatars into an empty/default or previously-Milkloud avatar slot.
      // This prevents an OAuth login from overwriting a user's uploaded local/R2 avatar.
      if (shouldSyncMilkloudAvatar(user.avatar_url, avatarUrl)) {
        await sql`UPDATE Users SET avatar_url = ${avatarUrl} WHERE id = ${user.id}`;
        user.avatar_url = avatarUrl;
      }

      // 4. Issue local JWT
      const token = jwt.sign(
        { id: user.id, username: user.username, email: user.email, role: user.role },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      // Best-effort refresh token: never block the OAuth callback on DB write.
      const refreshToken = await safeIssueRefreshToken(user.id);
      const setCookies = [
        buildCookieString('token', token, 7 * 24 * 60 * 60, req.headers.host)
      ];
      if (refreshToken) {
        setCookies.push(buildCookieString('refreshToken', refreshToken, 90 * 24 * 60 * 60, req.headers.host));
      }
      setCookies.push('milkloud_state=; Path=/; Max-Age=0'); // Clear state cookie
      res.setHeader('Set-Cookie', setCookies);

      const userResp = {
        id: user.id,
        username: user.username,
        email: user.email,
        avatar_url: user.avatar_url,
        role: user.role,
        milkloud_id: user.milkloud_id
      };
      rewriteUrlsInObject(userResp);
      return res.status(200).json({ token, refreshToken, user: userResp });
    } catch (error) {
      return sendError(res, error, { status: 500, publicMessage: '第三方登录失败，请稍后重试', code: 'milkloud_callback_failed' });
    }
  }

  // ---------- GitHub OAuth ----------
  // 流程：前端跳转 github-login → GitHub 授权页 → 回调到前端 /auth/github?code&state
  //      → 前端携带 code+state 调 github-callback → 这里换 access_token、绑定或登录。
  // 未登录调用 = 登录/自动注册；已登录（携带本站 JWT）调用 = 绑定当前账号。
  if (action === 'github-login') {
    if (!GITHUB_CONFIG.clientId || !GITHUB_CONFIG.clientSecret) {
      return sendClientError(res, 500, 'GitHub 登录暂未配置', 'github_not_configured');
    }
    const state = crypto.randomBytes(16).toString('hex');
    // state 服务端保存（10 分钟、一次性）；Cookie 作为同站兜底
    try {
      await redis.set(redis.key(`github:state:${state}`), '1', 'EX', 600);
    } catch (e) {
      console.warn('Failed to persist GitHub state in Redis:', e && e.message ? e.message : e);
    }
    res.setHeader('Set-Cookie', buildCookieString('github_state', state, 600, req.headers.host));

    const authUrl = new URL('https://github.com/login/oauth/authorize');
    authUrl.searchParams.set('client_id', GITHUB_CONFIG.clientId);
    authUrl.searchParams.set('redirect_uri', GITHUB_CONFIG.redirectUri);
    authUrl.searchParams.set('scope', 'read:user user:email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('allow_signup', 'true');
    return res.redirect(authUrl.toString());
  }

  if (action === 'github-callback') {
    if (req.method !== 'POST') {
      // GET 容错：GitHub App 后台若误把回调 URL 配成本 API 端点（常见误配），
      // 授权完成后 GitHub 会以 GET 302 到这里。此时校验 state 后转发到前端
      // 回调页（仅校验、不消费 state），由前端以 POST 继续正常交换流程。
      const qCode = req.query?.code || req.body?.code;
      const qState = req.query?.state || req.body?.state;
      if (qCode && qState) {
        let forwarded = false;
        try {
          const saved = await redis.get(redis.key(`github:state:${qState}`));
          if (saved) forwarded = true;
        } catch (e) {
          console.warn('GitHub state lookup failed (GET forward):', e && e.message ? e.message : e);
        }
        if (!forwarded) {
          const cookies = parseCookies(req);
          if (cookies.github_state && cookies.github_state === qState) forwarded = true;
        }
        if (forwarded) {
          const target = new URL(GITHUB_CONFIG.redirectUri);
          target.searchParams.set('code', qCode);
          target.searchParams.set('state', qState);
          return res.redirect(target.toString());
        }
      }
      return res.status(405).end();
    }
    const code = req.body?.code;
    const state = req.body?.state;
    if (!code || !state) return sendClientError(res, 400, 'code and state are required', 'invalid_request');

    // state 校验：Redis 优先（一次性消费），Cookie 兜底（同站场景）
    let stateValid = false;
    try {
      const stateKey = redis.key(`github:state:${state}`);
      const saved = await redis.get(stateKey);
      if (saved) {
        stateValid = true;
        await redis.del(stateKey);
      }
    } catch (e) {
      console.warn('GitHub state lookup failed:', e && e.message ? e.message : e);
    }
    if (!stateValid) {
      const cookies = parseCookies(req);
      if (cookies.github_state && cookies.github_state === state) stateValid = true;
    }
    if (!stateValid) return sendClientError(res, 400, 'Invalid state', 'invalid_oauth_state');

    // code → access_token
    let accessToken = null;
    try {
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_id: GITHUB_CONFIG.clientId,
          client_secret: GITHUB_CONFIG.clientSecret,
          code,
          redirect_uri: GITHUB_CONFIG.redirectUri,
        }),
      });
      const tokenData = await tokenRes.json().catch(() => null);
      if (!tokenRes.ok || !tokenData || !tokenData.access_token) {
        console.warn('GitHub token exchange failed:', tokenRes.status, tokenData);
        return sendClientError(res, 400, 'GitHub 授权失败，请重新发起登录', 'github_token_exchange_failed');
      }
      accessToken = tokenData.access_token;
    } catch (e) {
      return sendError(res, e, { status: 502, publicMessage: 'GitHub 授权失败，请重试', code: 'github_upstream_error' });
    }

    // access_token → GitHub 用户信息（无公开邮箱时再取 /user/emails 的已验证主邮箱）
    const ghHeaders = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Milracle',
    };
    let ghUser = null;
    try {
      const uRes = await fetch('https://api.github.com/user', { headers: ghHeaders });
      if (!uRes.ok) {
        console.warn('GitHub userinfo failed:', uRes.status);
        return sendClientError(res, 502, '获取 GitHub 用户信息失败', 'github_userinfo_failed');
      }
      ghUser = await uRes.json();
      if (!ghUser.email) {
        try {
          const eRes = await fetch('https://api.github.com/user/emails', { headers: ghHeaders });
          if (eRes.ok) {
            const emails = await eRes.json();
            const primary = Array.isArray(emails) ? emails.find((x) => x.primary && x.verified) : null;
            if (primary) ghUser.email = primary.email;
          }
        } catch { /* best-effort */ }
      }
    } catch (e) {
      return sendError(res, e, { status: 502, publicMessage: '获取 GitHub 用户信息失败', code: 'github_upstream_error' });
    }

    const githubId = String(ghUser.id);
    const githubLoginName = String(ghUser.login || `gh${githubId}`).slice(0, 100);

    // 数据库列预检：GitHub 绑定依赖 33 号迁移（Users.github_id / github_username）。
    // 若生产库未跑迁移，给出明确提示，而不是晦涩的 500。
    try {
      const { rows: colRows } = await sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users' AND column_name IN ('github_id', 'github_username')
      `;
      const colSet = new Set((colRows || []).map((r) => r.column_name));
      if (!colSet.has('github_id') || !colSet.has('github_username')) {
        return sendClientError(res, 500, 'GitHub 登录功能尚未完成数据库迁移，请联系管理员执行迁移脚本（33-add-github-to-users）', 'github_schema_missing');
      }
    } catch (e) {
      console.warn('[auth:github-callback] schema precheck failed:', e && e.message ? e.message : e);
    }

    const USER_FIELDS = 'id, username, email, avatar_url, bio, role, status, milkloud_id, github_id, github_username, created_at';
    const USER_FIELDS_FALLBACK = 'id, username, email, avatar_url, bio, role, status, milkloud_id, created_at';
    // 兼容旧库/列缺失：完整字段查询失败时回退到窄字段集（参考 admin.js 对 status 的 fallback）
    const queryUserBy = async (column, value) => {
      if (!['github_id', 'email', 'username'].includes(column)) {
        throw new Error('unsafe user column: ' + column);
      }
      try {
        // 列名经白名单校验，直接拼接；值走 $1 参数化（@vercel/postgres 无 sql.raw，沿用 admin.js 的 sql.query 模式）
        const { rows } = await sql.query(`SELECT ${USER_FIELDS} FROM Users WHERE ${column} = $1`, [value]);
        return rows[0] || null;
      } catch (err) {
        console.warn('[auth:github-callback] full user select failed, falling back to narrower fields:', err && err.message ? err.message : err);
        const { rows } = await sql.query(`SELECT ${USER_FIELDS_FALLBACK} FROM Users WHERE ${column} = $1`, [value]);
        return rows[0] || null;
      }
    };

    try {
      // 已登录（携带本站 JWT）→ 绑定当前账号
      let me = null;
      try {
        const authHeader = req.headers.authorization;
        if (authHeader) me = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
      } catch { me = null; }

      const linked = await queryUserBy('github_id', githubId);

      if (me) {
        if (linked && linked.id !== me.id) {
          return sendClientError(res, 409, '该 GitHub 账号已绑定其他 Milracle 账号', 'github_already_bound');
        }
        if (linked && linked.id === me.id) {
          rewriteUrlsInObject(linked);
          return res.status(200).json({ message: '该 GitHub 账号已绑定当前账号', bound: true, user: linked, data: linked });
        }
        const { rows: updated } = await sql`
          UPDATE Users SET github_id = ${githubId}, github_username = ${githubLoginName}
          WHERE id = ${me.id}
          RETURNING id, username, email, avatar_url, bio, role, status, milkloud_id, github_id, github_username, created_at
        `;
        const user = updated[0];
        rewriteUrlsInObject(user);
        // 绑定成功后失效 users:get/users:detail 缓存（含 viewer 维度），避免设置页拉到旧数据覆盖 localStorage
        try {
          const cache = (await import('../_utils/cache.js')).default;
          const localCache = (await import('../_utils/localCache.js')).default;
          await cache.invalidatePattern(`users:get:${me.id}:*`);
          await cache.invalidatePattern(`users:detail:${me.id}:*`);
          try { localCache.delPrefix('users:'); } catch { /* best-effort: ignore */ }
        } catch (e) { console.warn('Cache invalidate after github bind failed', e && e.message ? e.message : e); }
        return res.status(200).json({ message: 'GitHub 绑定成功', bound: true, user, data: user });
      }

      // 未登录：已绑定 → 直接登录
      if (linked) {
        if (linked.status === 'banned') {
          return sendClientError(res, 403, '您的账号已被封禁，无法登录', 'account_banned');
        }
        const token = jwt.sign(
          { id: linked.id, username: linked.username, email: linked.email, role: linked.role },
          JWT_SECRET,
          { expiresIn: '7d' }
        );
        const refreshToken = await safeIssueRefreshToken(linked.id);
        const setCookies = [buildCookieString('token', token, 7 * 24 * 60 * 60, req.headers.host)];
        if (refreshToken) setCookies.push(buildCookieString('refreshToken', refreshToken, 90 * 24 * 60 * 60, req.headers.host));
        res.setHeader('Set-Cookie', setCookies);
        const userResp = {
          id: linked.id, username: linked.username, email: linked.email,
          avatar_url: linked.avatar_url, role: linked.role, milkloud_id: linked.milkloud_id,
          github_id: linked.github_id, github_username: linked.github_username,
        };
        rewriteUrlsInObject(userResp);
        return res.status(200).json({ token, refreshToken, user: userResp, created: false });
      }

      // 未绑定：按邮箱关联已有账号，否则自动注册
      let account = null;
      let createdNew = false;
      const normalizedGhEmail = typeof ghUser.email === 'string' ? ghUser.email.trim().toLowerCase() : '';
      if (normalizedGhEmail) {
        const { rows: byEmailRows } = await sql`SELECT * FROM Users WHERE LOWER(TRIM(email)) = ${normalizedGhEmail} LIMIT 1`;
        if (byEmailRows.length > 0) account = byEmailRows[0];
      }

      if (account) {
        if (account.github_id && account.github_id !== githubId) {
          return sendClientError(res, 409, '该邮箱对应的账号已绑定其他 GitHub 账号', 'github_already_bound');
        }
        await sql`UPDATE Users SET github_id = ${githubId}, github_username = ${githubLoginName} WHERE id = ${account.id}`;
        account.github_id = githubId;
        account.github_username = githubLoginName;
      } else {
        if (!normalizedGhEmail) {
          return sendClientError(res, 400, 'GitHub 账号没有可用邮箱，无法自动创建账号；请先注册后绑定', 'github_email_missing');
        }
        // 用户名占用时回退到 gh<id>（id 唯一，必然可用）
        let username = githubLoginName;
        const { rows: taken } = await sql`SELECT 1 FROM Users WHERE username = ${username}`;
        if (taken.length) username = `gh${githubId}`;
        const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
        const { rows: createdRows } = await sql`
          INSERT INTO Users (email, username, password_hash, status, github_id, github_username)
          VALUES (${normalizedGhEmail}, ${username}, ${passwordHash}, 'active', ${githubId}, ${githubLoginName})
          RETURNING id, username, email, avatar_url, bio, role, status, milkloud_id, github_id, github_username, created_at
        `;
        account = createdRows[0];
        createdNew = true;
      }

      // 邮箱关联/新注册绑定后同样失效 users:get 缓存（含 viewer 维度）
      try {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        await cache.invalidatePattern(`users:get:${account.id}:*`);
        await cache.invalidatePattern(`users:detail:${account.id}:*`);
        try { localCache.delPrefix('users:'); } catch { /* best-effort: ignore */ }
      } catch (e) { console.warn('Cache invalidate after github link failed', e && e.message ? e.message : e); }

      if (account.status === 'banned') {
        return sendClientError(res, 403, '您的账号已被封禁，无法登录', 'account_banned');
      }
      const token = jwt.sign(
        { id: account.id, username: account.username, email: account.email, role: account.role },
        JWT_SECRET,
        { expiresIn: '7d' }
      );
      const refreshToken = await safeIssueRefreshToken(account.id);
      const setCookies = [buildCookieString('token', token, 7 * 24 * 60 * 60, req.headers.host)];
      if (refreshToken) setCookies.push(buildCookieString('refreshToken', refreshToken, 90 * 24 * 60 * 60, req.headers.host));
      res.setHeader('Set-Cookie', setCookies);
      const userResp = {
        id: account.id, username: account.username, email: account.email,
        avatar_url: account.avatar_url, role: account.role, milkloud_id: account.milkloud_id,
        github_id: account.github_id, github_username: account.github_username,
      };
      rewriteUrlsInObject(userResp);
      return res.status(200).json({ token, refreshToken, user: userResp, created: createdNew });
    } catch (error) {
      // 并发注册/绑定的唯一约束冲突（email/username/github_id）：
      // 冲突后按 github_id 重查，命中且未封禁则当作正常登录处理
      if (error && error.code === '23505' && typeof githubId !== 'undefined') {
        try {
          const linkedUser = await queryUserBy('github_id', githubId);
          if (linkedUser && linkedUser.status !== 'banned') {
            const retryToken = jwt.sign(
              { id: linkedUser.id, username: linkedUser.username, email: linkedUser.email, role: linkedUser.role },
              JWT_SECRET,
              { expiresIn: '7d' }
            );
            const retryRefresh = await safeIssueRefreshToken(linkedUser.id);
            const retryCookies = [buildCookieString('token', retryToken, 7 * 24 * 60 * 60, req.headers.host)];
            if (retryRefresh) retryCookies.push(buildCookieString('refreshToken', retryRefresh, 90 * 24 * 60 * 60, req.headers.host));
            res.setHeader('Set-Cookie', retryCookies);
            const userResp = {
              id: linkedUser.id, username: linkedUser.username, email: linkedUser.email,
              avatar_url: linkedUser.avatar_url, role: linkedUser.role, milkloud_id: linkedUser.milkloud_id,
              github_id: linkedUser.github_id, github_username: linkedUser.github_username,
            };
            rewriteUrlsInObject(userResp);
            return res.status(200).json({ token: retryToken, refreshToken: retryRefresh, user: userResp, created: false });
          }
        } catch { /* fall through to generic error */ }
      }
      console.error('[auth:github-callback] error:', { message: error && error.message, code: error && error.code, stack: error && error.stack });
      return sendError(res, error, { status: 500, publicMessage: '第三方登录失败，请稍后重试', code: 'github_callback_failed' });
    }
  }

  // Activate account for existing users who were pending
  if (action === 'activate') {
    if (req.method !== 'POST') return res.status(405).end();

    const { email: rawEmail, code } = req.body;
    const emailCheck = validateStrictEmail(rawEmail);
    if (!emailCheck.ok) {
      return sendClientError(res, 400, emailCheck.error, emailCheck.code);
    }
    const email = emailCheck.email;
    const normalizedCode = String(code || '').trim();
    if (!normalizedCode) return sendClientError(res, 400, 'email and code required', 'invalid_request');

    try {
      // 防爆破：同一邮箱 10 分钟窗口最多 10 次尝试
      try {
        const attemptKey = redis.key(`activate_attempts:${email}`);
        const attempts = parseInt((await redis.get(attemptKey)) || '0', 10);
        if (attempts >= 10) {
          return sendClientError(res, 429, '尝试次数过多，请重新获取验证码', 'too_many_attempts');
        }
        await redis.set(attemptKey, String(attempts + 1), 'EX', 600);
      } catch (e) {
        console.warn('Attempt limiter (activate) failed, allowing request', e && e.message ? e.message : e);
      }

      const redisKey = redis.key(`verify:${email}`);
      const cached = await redis.get(redisKey);
      let valid = false;

      if (cached && String(cached) === normalizedCode) {
        valid = true;
        await redis.del(redisKey);
        try { await sql`DELETE FROM VerificationCodes WHERE LOWER(TRIM(email)) = ${email}`; } catch (e) { console.warn('Failed to delete verification code from DB after Redis hit', e && e.message ? e.message : e); }
      } else {
        const { rows: codes } = await sql`
          SELECT * FROM VerificationCodes WHERE LOWER(TRIM(email)) = ${email} AND code = ${normalizedCode} AND expires_at > NOW()
        `;
        if (codes.length > 0) {
          valid = true;
          await sql`DELETE FROM VerificationCodes WHERE LOWER(TRIM(email)) = ${email}`;
        }
      }

      if (!valid) return sendClientError(res, 400, 'Invalid or expired verification code', 'invalid_code');

      // Set user status to active
      await sql`UPDATE Users SET status = 'active' WHERE LOWER(TRIM(email)) = ${email}`;
      try { await redis.del(redis.key(`activate_attempts:${email}`)); } catch { /* best-effort */ }
      return res.status(200).json({ message: 'Account activated' });
    } catch (e) {
      return sendError(res, e, { status: 500, publicMessage: '账号激活失败，请稍后重试', code: 'activate_failed' });
    }
  }

  if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production') {
    return res.status(404).json({ error: 'Invalid action', actionReceived: action, query: req.query });
  }

  return res.status(404).json({ error: 'Invalid action' });
}

// Named exports for unit testing (internal helpers). Not part of the HTTP contract.
export {
  safeIssueRefreshToken,
  sendError,
  withTimeout,
  isMissingTableError,
  ensureRefreshTokensTable,
  insertRefreshToken,
  hashToken,
  buildCookieString
};
