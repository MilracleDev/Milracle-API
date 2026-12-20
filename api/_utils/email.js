import dotenv from 'dotenv';
import path from 'path';
import nodemailer from 'nodemailer';

// Load .env.local in development if SMTP vars are not yet loaded.
if (process.env.NODE_ENV !== 'production' && !process.env.EMAIL_HOST) {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
}

const DEFAULT_ATTEMPT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = 400;

export function getSmtpConfig() {
  const host = String(process.env.EMAIL_HOST || '').trim();
  const portRaw = String(process.env.EMAIL_PORT || '').trim();
  const port = parseInt(portRaw, 10);
  const user = String(process.env.EMAIL_USER || '').trim();
  const pass = String(process.env.EMAIL_PASS || '').trim();
  const fromName = String(process.env.EMAIL_FROM_NAME || 'Team Milracle').trim() || 'Team Milracle';
  const secure = process.env.EMAIL_SECURE !== undefined
    ? String(process.env.EMAIL_SECURE).trim().toLowerCase() === 'true'
    : port === 465;
  const debug = String(process.env.EMAIL_DEBUG || '').trim().toLowerCase() === 'true';
  return { host, port, user, pass, fromName, secure, debug };
}

export function isEmailConfigured() {
  const cfg = getSmtpConfig();
  return Boolean(cfg.host && Number.isFinite(cfg.port) && cfg.port > 0 && cfg.user && cfg.pass);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`SMTP operation timed out after ${ms}ms`)), ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeout,
  ]);
}

function createServerlessTransport(cfg, timeoutMs) {
  // Serverless-safe: non-pooled fresh transport per send, explicitly closed in finally.
  // Avoids stale pooled sockets frozen across Vercel invocations and unawaited startup verify().
  return nodemailer.createTransport({
    pool: false,
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    tls: {
      rejectUnauthorized: false,
    },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    logger: cfg.debug,
    debug: cfg.debug,
  });
}

/**
 * Sends a single email with bounded Serverless timeout budget:
 * at most 2 attempts x 8s + 400ms backoff = 16.4s worst-case (< Vercel 30s maxDuration).
 */
export async function sendMailWithRetry(
  { to, subject, text, html, label = 'email' },
  {
    createTransport = createServerlessTransport,
    attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
    maxAttempts = Math.min(2, Math.max(1, parseInt(process.env.EMAIL_SEND_RETRIES || String(DEFAULT_MAX_ATTEMPTS), 10) || DEFAULT_MAX_ATTEMPTS)),
    backoffMs = RETRY_BACKOFF_MS,
  } = {}
) {
  const cfg = getSmtpConfig();
  if (!cfg.host || !Number.isFinite(cfg.port) || cfg.port <= 0 || !cfg.user || !cfg.pass) {
    const msg = 'SMTP transporter not configured. Skipping email send.';
    console.warn(msg);
    return { ok: false, skipped: true, message: msg };
  }

  const from = `"${cfg.fromName}" <${cfg.user}>`;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const transport = createTransport(cfg, attemptTimeoutMs);
    try {
      const info = await withTimeout(
        transport.sendMail({ from, to, subject, text, html }),
        attemptTimeoutMs
      );
      return info;
    } catch (err) {
      lastErr = err;
      console.error(`[email:${label}] attempt ${attempt}/${maxAttempts} failed:`, err && err.message ? err.message : err);
      if (attempt < maxAttempts && backoffMs > 0) {
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    } finally {
      try {
        if (transport && typeof transport.close === 'function') transport.close();
      } catch { /* best-effort close */ }
    }
  }

  throw lastErr;
}

export async function sendVerificationEmail(to, code) {
  const subject = 'Milracle - 您的注册验证码';
  const html = buildVerificationHtml(code);
  const text = `Milracle 注册验证码\n\n您的验证码是: ${code}\n有效期: 10 分钟。\n\n如果不是您本人操作，请忽略此邮件。`;
  return sendMailWithRetry({ to, subject, text, html, label: 'verification' });
}

export async function sendResetPasswordEmail(to, code) {
  const subject = 'Milracle - 密码重置验证码';
  const html = buildResetHtml(code);
  const text = `Milracle 密码重置验证码\n\n您的重置验证码是: ${code}\n有效期: 10 分钟。\n\n如果不是您本人操作，请忽略此邮件。`;
  return sendMailWithRetry({ to, subject, text, html, label: 'reset-password' });
}

export async function sendEmailChangeEmail(to, code) {
  const subject = 'Milracle - 更换邮箱验证码';
  const html = buildEmailChangeHtml(code);
  const text = `Milracle 更换邮箱验证码\n\n您的验证码是: ${code}\n有效期: 10 分钟。\n\n如果不是您本人操作，请立即修改密码并忽略此邮件。`;
  return sendMailWithRetry({ to, subject, text, html, label: 'email-change' });
}

function buildVerificationHtml(code) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Milracle 验证码</title>
</head>
<body style="background:#f4f8ff;margin:0;padding:0;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="padding:24px 0;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="480" style="background:#fff;border-radius:14px;border:1px solid #f1f5f9;box-shadow:0 4px 18px 0 rgba(16,24,40,0.07);overflow:hidden;">
          <tr>
            <td align="center" style="padding:36px 0 14px;">
              <img src="https://res.phizone.cn/K3Z5LT1x9ah3vpSZE0PMXIKAaqqkq6ot/Milracle.jpg" alt="Milracle Logo" width="56" height="56" style="border-radius:18px;box-shadow:0 2px 8px rgba(68,98,255,0.10);" />
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:0 32px 12px;">
              <div style="font-size:22px;font-weight:800;color:#1e293b;font-family:Arial,Helvetica,sans-serif;letter-spacing:.5px;">Milracle 验证码</div>
              <div style="font-size:13px;color:#64748b;margin-top:6px;">欢迎加入 Milracle 社区，下面是您的邮件验证码</div>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:24px 0 8px;">
              <div style="display:inline-block;background:linear-gradient(90deg,#6366f1,#38bdf8);border-radius:10px;padding:18px 34px;font-family:monospace;font-size:34px;font-weight:bold;letter-spacing:14px;color:#fff;border:1px solid #e0e7ef;box-shadow:0 0 0 3px #f1f5f9;">
                ${code}
              </div>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:12px 38px 5px;">
              <div style="font-size:13px;color:#3b3b47;">验证码 10 分钟内有效。如非本人操作请忽略此邮件。</div>
            </td>
          </tr>
          <tr>
            <td align="right" style="padding:16px 28px 28px;">
              <span style="font-size:12px;color:#a0aec0;">Milracle 团队</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildResetHtml(code) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Milracle 密码重置</title>
</head>
<body style="background:#f7fbff;margin:0;padding:0;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="padding:24px 0;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="480" style="background:#fff;border-radius:14px;border:1px solid #f1f5f9;box-shadow:0 4px 18px 0 rgba(16,24,40,0.07);overflow:hidden;">
          <tr>
            <td align="center" style="padding:36px 0 14px;">
              <img src="https://res.phizone.cn/K3Z5LT1x9ah3vpSZE0PMXIKAaqqkq6ot/Milracle.jpg" alt="Milracle Logo" width="56" height="56" style="border-radius:18px;box-shadow:0 2px 8px rgba(68,98,255,0.10);" />
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:0 32px 12px;">
              <div style="font-size:22px;font-weight:800;color:#1e293b;font-family:Arial,Helvetica,sans-serif;letter-spacing:.5px;">密码重置验证码</div>
              <div style="font-size:13px;color:#64748b;margin-top:6px;">您正在进行密码重置操作，请确认是本人操作。</div>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:24px 0 8px;">
              <div style="display:inline-block;background:linear-gradient(90deg,#38bdf8,#6366f1);border-radius:10px;padding:18px 34px;font-family:monospace;font-size:34px;font-weight:bold;letter-spacing:14px;color:#fff;border:1px solid #e0e7ef;box-shadow:0 0 0 3px #f1f5f9;">
                ${code}
              </div>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:12px 38px 5px;">
              <div style="font-size:13px;color:#3b3b47;">验证码 10 分钟内有效。如非本人操作请忽略此邮件。</div>
            </td>
          </tr>
          <tr>
            <td align="right" style="padding:16px 28px 28px;">
              <span style="font-size:12px;color:#a0aec0;">Milracle 团队</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildEmailChangeHtml(code) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Milracle 更换邮箱</title>
</head>
<body style="background:#f7fbff;margin:0;padding:0;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="padding:24px 0;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="480" style="background:#fff;border-radius:14px;border:1px solid #f1f5f9;box-shadow:0 4px 18px 0 rgba(16,24,40,0.07);overflow:hidden;">
          <tr>
            <td align="center" style="padding:36px 0 14px;">
              <img src="https://res.phizone.cn/K3Z5LT1x9ah3vpSZE0PMXIKAaqqkq6ot/Milracle.jpg" alt="Milracle Logo" width="56" height="56" style="border-radius:18px;box-shadow:0 2px 8px rgba(68,98,255,0.10);" />
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:0 32px 12px;">
              <div style="font-size:22px;font-weight:800;color:#1e293b;font-family:Arial,Helvetica,sans-serif;letter-spacing:.5px;">更换邮箱验证码</div>
              <div style="font-size:13px;color:#64748b;margin-top:6px;">您正在更换 Milracle 账号邮箱，请确认是本人操作。</div>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:24px 0 8px;">
              <div style="display:inline-block;background:linear-gradient(90deg,#38bdf8,#6366f1);border-radius:10px;padding:18px 34px;font-family:monospace;font-size:34px;font-weight:bold;letter-spacing:14px;color:#fff;border:1px solid #e0e7ef;box-shadow:0 0 0 3px #f1f5f9;">
                ${code}
              </div>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:12px 38px 5px;">
              <div style="font-size:13px;color:#3b3b47;">验证码 10 分钟内有效。换绑成功后请使用新邮箱登录。如非本人操作请忽略此邮件。</div>
            </td>
          </tr>
          <tr>
            <td align="right" style="padding:16px 28px 28px;">
              <span style="font-size:12px;color:#a0aec0;">Milracle 团队</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// Export HTML builders for debugging/usage
export { buildVerificationHtml, buildResetHtml, buildEmailChangeHtml };
