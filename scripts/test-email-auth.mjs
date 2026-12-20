import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// Isolate from .env.local BEFORE importing redis.js so unit tests never touch real Redis or Postgres.
process.env.NODE_ENV = 'production';
process.env.REDIS_URL = '';
process.env.POSTGRES_URL = 'postgresql://test:test@localhost:5432/milracle_test';

// 1. Initialize in-memory Redis before config.js can load .env.local
await import('../api/_utils/redis.js');

// 2. Patch VercelPool.prototype.query before any handler runs SQL
const pgMod = await import('@vercel/postgres');
const queryLog = [];
let mockQueryImpl = async () => ({ rows: [], rowCount: 0 });
pgMod.VercelPool.prototype.query = async function (text, params = []) {
  queryLog.push({ text, params });
  return mockQueryImpl(text, params);
};

// 3. Import config (which may load .env.local), then explicitly restore production & scrub EMAIL_* for test isolation
const { JWT_SECRET } = await import('../api/_utils/config.js');
process.env.NODE_ENV = 'production';
process.env.POSTGRES_URL = 'postgresql://test:test@localhost:5432/milracle_test';
delete process.env.EMAIL_HOST;
delete process.env.EMAIL_PORT;
delete process.env.EMAIL_USER;
delete process.env.EMAIL_PASS;

const { validateStrictEmail, validateLoginIdentifier } = await import('../api/_utils/emailValidation.js');
const {
  getSmtpConfig,
  isEmailConfigured,
  sendMailWithRetry,
  buildVerificationHtml,
  buildResetHtml,
  buildEmailChangeHtml,
} = await import('../api/_utils/email.js');
const { default: authHandler } = await import('../api/v2/auth.js');
const { default: userHandler } = await import('../api/v2/user.js');
const { up: normalizeMigration } = await import('./migrations/38-normalize-user-emails.js');
const jwt = (await import('jsonwebtoken')).default;

// Scrub env AFTER all module imports (r2.js / config.js load .env.local at import time)
process.env.NODE_ENV = 'production';
process.env.POSTGRES_URL = 'postgresql://test:test@localhost:5432/milracle_test';
delete process.env.EMAIL_HOST;
delete process.env.EMAIL_PORT;
delete process.env.EMAIL_USER;
delete process.env.EMAIL_PASS;

function invoke(handler, { method = 'POST', url = '/api/v2/auth', query = {}, headers = {}, body = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { ...headers };
    req.query = { ...query };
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

    handler(req, res).catch(reject);
  });
}

test('validateStrictEmail rejects leading/trailing/internal spaces and normalizes case', () => {
  assert.equal(validateStrictEmail(' user@example.com').ok, false);
  assert.equal(validateStrictEmail(' user@example.com').code, 'email_contains_whitespace');
  assert.equal(validateStrictEmail('user@example.com ').code, 'email_contains_whitespace');
  assert.equal(validateStrictEmail('us er@example.com').code, 'email_contains_whitespace');
  assert.equal(validateStrictEmail('user@exam\tple.com').code, 'email_contains_whitespace');
  assert.equal(validateStrictEmail('not-an-email').code, 'invalid_email');
  assert.equal(validateStrictEmail('user@a.b').code, 'invalid_email');

  const ok = validateStrictEmail('Alice.Dev@Example.COM');
  assert.equal(ok.ok, true);
  assert.equal(ok.email, 'alice.dev@example.com');
});

test('validateLoginIdentifier rejects email with whitespace while allowing clean usernames', () => {
  const bad = validateLoginIdentifier(' alice@example.com ');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'email_contains_whitespace');

  const emailOk = validateLoginIdentifier('Alice@Example.com');
  assert.equal(emailOk.ok, true);
  assert.equal(emailOk.isEmail, true);
  assert.equal(emailOk.normalizedEmail, 'alice@example.com');

  const userOk = validateLoginIdentifier('星鸿');
  assert.equal(userOk.ok, true);
  assert.equal(userOk.isEmail, false);
  assert.equal(userOk.value, '星鸿');
});

test('email.js trims env vars, retries once with non-pooled transport, closes handle, and uses 10-min copy', async () => {
  assert.equal(isEmailConfigured(), false);
  process.env.EMAIL_HOST = ' smtp.example.com \r\n';
  process.env.EMAIL_PORT = ' 465 ';
  process.env.EMAIL_USER = ' noreply@example.com ';
  process.env.EMAIL_PASS = ' secret ';
  try {
    const cfg = getSmtpConfig();
    assert.equal(cfg.host, 'smtp.example.com');
    assert.equal(cfg.port, 465);
    assert.equal(cfg.user, 'noreply@example.com');
    assert.equal(cfg.pass, 'secret');
    assert.equal(cfg.secure, true);
    assert.equal(isEmailConfigured(), true);

    let attempts = 0;
    let closed = 0;
    let sentFrom = '';
    const info = await sendMailWithRetry(
      { to: 'alice@example.com', subject: 'Test', text: 'Hi', html: '<p>Hi</p>', label: 'unit' },
      {
        attemptTimeoutMs: 500,
        maxAttempts: 2,
        backoffMs: 10,
        createTransport: () => ({
          sendMail: async (msg) => {
            attempts++;
            sentFrom = msg.from;
            if (attempts === 1) throw new Error('ECONNRESET');
            return { messageId: 'msg-2', response: '250 OK' };
          },
          close: () => { closed++; },
        }),
      }
    );

    assert.equal(attempts, 2);
    assert.equal(closed, 2);
    assert.equal(sentFrom, '"Team Milracle" <noreply@example.com>');
    assert.equal(info.messageId, 'msg-2');
    assert.match(buildVerificationHtml('123456'), /10 分钟/);
    assert.match(buildResetHtml('123456'), /10 分钟/);
    assert.match(buildEmailChangeHtml('123456'), /10 分钟/);
  } finally {
    delete process.env.EMAIL_HOST;
    delete process.env.EMAIL_PORT;
    delete process.env.EMAIL_USER;
    delete process.env.EMAIL_PASS;
  }
});

test('auth endpoints reject whitespace emails with 400 and fail loudly (503) in prod when SMTP unconfigured', async () => {
  queryLog.length = 0;
  for (const [action, body] of [
    ['register', { email: ' bad@example.com', username: 'testu', password: 'Password1!' }],
    ['login', { login: 'bad@example.com ', password: 'Password1!' }],
    ['verify', { email: 'b ad@example.com' }],
    ['activate', { email: 'bad@example.com ', code: '123456' }],
    ['reset-password', { email: ' bad@example.com' }],
  ]) {
    const r = await invoke(authHandler, { query: { action }, body });
    assert.equal(r.status, 400, `${action} should return 400`);
    assert.equal(r.body.code, 'email_contains_whitespace', `${action} should report email_contains_whitespace`);
  }

  // Production unconfigured SMTP must return 503 rather than silently succeeding with 200
  const rReset = await invoke(authHandler, {
    query: { action: 'reset-password' },
    body: { email: 'alice@example.com' },
  });
  assert.equal(rReset.status, 503);
  assert.equal(rReset.body.code, 'email_service_unavailable');

  const rVerify = await invoke(authHandler, {
    query: { action: 'verify' },
    body: { email: 'alice@example.com' },
  });
  assert.equal(rVerify.status, 503);
  assert.equal(rVerify.body.code, 'email_service_unavailable');

  const rReg = await invoke(authHandler, {
    query: { action: 'register' },
    body: { email: 'alice@example.com', username: 'alice', password: 'Password1!' },
  });
  assert.equal(rReg.status, 503);
  assert.equal(rReg.body.code, 'email_service_unavailable');
  assert.equal(queryLog.length, 0, 'No DB queries should have executed on rejected requests');
});

test('auth login and reset-password query with LOWER(TRIM(email)) for legacy compatibility', async () => {
  queryLog.length = 0;
  mockQueryImpl = async () => ({ rows: [], rowCount: 0 });
  const rLogin = await invoke(authHandler, {
    query: { action: 'login' },
    body: { login: 'Legacy.User@Example.COM', password: 'Password1!' },
  });
  assert.equal(rLogin.status, 401);
  assert.equal(queryLog.length, 1);
  assert.match(queryLog[0].text, /LOWER\(TRIM\(email\)\)/);
  assert.deepEqual(queryLog[0].params, ['legacy.user@example.com']);
});

test('user send-email-code and change-email strictly reject emails with whitespace', async () => {
  const secret = JWT_SECRET || 'fallback-test-secret';
  const token = jwt.sign({ id: 7, username: 'alice', email: 'alice@example.com', role: 'user' }, secret);
  const headers = { authorization: `Bearer ${token}` };

  const r1 = await invoke(userHandler, {
    url: '/api/v2/user',
    query: { action: 'send-email-code' },
    headers,
    body: { email: ' new@example.com ', password: 'Password1!' },
  });
  assert.equal(r1.status, 400);
  assert.equal(r1.body.code, 'email_contains_whitespace');

  const r2 = await invoke(userHandler, {
    url: '/api/v2/user',
    query: { action: 'change-email' },
    headers,
    body: { email: 'new@example.com ', code: '123456' },
  });
  assert.equal(r2.status, 400);
  assert.equal(r2.body.code, 'email_contains_whitespace');
});

test('migration 38-normalize-user-emails skips collisions and normalizes clean dirty rows', async () => {
  const updates = [];
  const fakeSql = async (strings, ...values) => {
    const q = strings.join('?');
    if (q.includes('SELECT id, email, LOWER(TRIM(email))')) {
      return {
        rows: [
          { id: 1, email: ' Alice@Example.com ', normalized: 'alice@example.com' },
          { id: 2, email: ' Bob@Example.com', normalized: 'bob@example.com' },
        ],
      };
    }
    if (q.includes('SELECT id FROM Users')) {
      return { rows: values[0] === 'bob@example.com' ? [{ id: 99 }] : [] };
    }
    if (q.includes('UPDATE Users SET email')) {
      updates.push({ email: values[0], id: values[1] });
    }
    return { rows: [] };
  };
  fakeSql.query = async () => ({ rows: [] });

  await normalizeMigration(fakeSql);
  assert.deepEqual(updates, [{ email: 'alice@example.com', id: 1 }]);
});
