
import dotenv from 'dotenv';
import path from 'path';
import nodemailer from 'nodemailer';

let transporter = null;

// Load .env.local if we are in development and variables are missing
if (process.env.NODE_ENV !== 'production' && !process.env.EMAIL_HOST) {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
}

console.log('Email Config Loaded:', {
  host: process.env.EMAIL_HOST,
  port: process.env.EMAIL_PORT,
  user: process.env.EMAIL_USER
});


// Validate configuration early and create transporter only if configured.
const REQUIRED_EMAIL_ENV = ['EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'EMAIL_PASS'];
const missingEnv = REQUIRED_EMAIL_ENV.filter(k => !process.env[k]);
if (missingEnv.length) {
  console.warn('SMTP configuration missing env vars:', missingEnv);
  if (process.env.NODE_ENV === 'production') {
    // In production, we warn explicitly. We avoid silently defaulting to fake SMTP.
    console.error('SMTP not configured in production. Email sending will fail until SMTP env vars are provided.');
  }
} else {
  transporter = nodemailer.createTransport({
    pool: true,
    host: process.env.EMAIL_HOST,
    port: parseInt(process.env.EMAIL_PORT, 10),
    secure: String(process.env.EMAIL_PORT) === '465',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
    tls: {
      rejectUnauthorized: false,
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
    logger: true,
    debug: true,
    // Prevent unbounded pool growth when SMTP is slow/unresponsive.
    maxConnections: parseInt(process.env.EMAIL_MAX_CONNECTIONS || '3', 10),
    maxMessages: parseInt(process.env.EMAIL_MAX_MESSAGES || '100', 10),
  });
  // Verify connection configuration immediately so we fail-fast if credentials are wrong.
  transporter.verify().then(() => {
    console.info('SMTP transporter verified and ready to send messages.');
  }).catch((err) => {
    console.error('SMTP transporter verification failed:', err && err.message ? err.message : err);
  });
}

// Small helper to bound async operations with a timeout so we don't block forever.
function withTimeout(promise, ms = 10000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Operation timed out')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }).catch((e) => { clearTimeout(t); reject(e); });
  });
}

export async function sendVerificationEmail(to, code) {
  console.log('Sending email to:', to);
  console.log('SMTP Config:', {
    host: process.env.EMAIL_HOST,
    port: process.env.EMAIL_PORT,
    secure: process.env.EMAIL_PORT == '465',
    user: process.env.EMAIL_USER
  });

  const subject = 'Milracle - 您的注册验证码';
  const html = buildVerificationHtml(code);
  const text = `Milracle 注册验证码\n\n您的验证码是: ${code}\n有效期: 5 分钟。\n\n如果不是您本人操作，请忽略此邮件。`;

  if (!transporter) {
    const msg = 'SMTP transporter not configured. Skipping email send.';
    console.warn(msg);
    // In development, we helpfully return a fake info object so flows that rely
    // on the email call don't crash. In production, also return a similar object
    // but the logs are more severe. Up to the caller to communicate to user.
    return { ok: false, skipped: true, message: msg };
  }

  try {
    const info = await withTimeout(transporter.sendMail({
      from: `"Team Milracle" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      text,
      html,
    }), 10000);
    return info;
  } catch (e) {
    console.error('Failed to send verification email (timed/errored):', e && e.message ? e.message : e);

    // Some SMTP servers (or network middleboxes) may reset pooled connections unexpectedly.
    // As a fallback, attempt a single non-pooled transient send using a fresh transporter.
    try {
      console.info('Attempting fallback non-pooled send for verification email...');
      const tempTransport = nodemailer.createTransport({
        pool: false,
        host: process.env.EMAIL_HOST,
        port: parseInt(process.env.EMAIL_PORT, 10),
        secure: String(process.env.EMAIL_PORT) === '465',
        auth: {
          user: process.env.EMAIL_USER,
          pass: process.env.EMAIL_PASS,
        },
        tls: { rejectUnauthorized: false },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 8000,
        logger: true,
        debug: true,
      });

      const info2 = await withTimeout(tempTransport.sendMail({
        from: `"Team Milracle" <${process.env.EMAIL_USER}>`,
        to,
        subject,
        text,
        html,
      }), 10000);

      try { if (typeof tempTransport.close === 'function') tempTransport.close(); } catch { /* best-effort: ignore on transport close */ }
      console.info('Fallback send succeeded', info2 && (info2.messageId || info2.response));
      return info2;
    } catch (e2) {
      console.error('Fallback send also failed:', e2 && e2.message ? e2.message : e2);
      // Rethrow original error so upstream handlers see the initial cause (it may be more relevant).
      throw e;
    }
  }
}

export async function sendResetPasswordEmail(to, code) {
  const subject = 'Milracle - 密码重置验证码';
  const html = buildResetHtml(code);
  const text = `Milracle 密码重置验证码\n\n您的重置验证码是: ${code}\n有效期: 5 分钟。\n\n如果不是您本人操作，请忽略此邮件。`;

  if (!transporter) {
    const msg = 'SMTP transporter not configured. Skipping email send.';
    console.warn(msg);
    return { ok: false, skipped: true, message: msg };
  }

  try {
    const info = await withTimeout(transporter.sendMail({
      from: `"Team Milracle" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      text,
      html,
    }), 10000);
    return info;
  } catch (e) {
    console.error('Failed to send password reset email (timed/errored):', e && e.message ? e.message : e);

    // Fallback/retry logic: try multiple non-pooled transient sends with backoff.
    console.info('Attempting retries with non-pooled transport for password reset email...');

    const maxRetries = parseInt(process.env.EMAIL_SEND_RETRIES || '2', 10);
    let lastErr = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.info(`Retry attempt ${attempt} for password reset email`);
        const tempTransport = nodemailer.createTransport({
          pool: false,
          host: process.env.EMAIL_HOST,
          port: parseInt(process.env.EMAIL_PORT, 10),
          secure: String(process.env.EMAIL_PORT) === '465',
          auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS,
          },
          tls: { rejectUnauthorized: false },
          connectionTimeout: 8000,
          greetingTimeout: 8000,
          socketTimeout: 8000,
          logger: true,
          debug: true,
        });

        const info2 = await withTimeout(tempTransport.sendMail({
          from: `"Milracle Team" <${process.env.EMAIL_USER}>`,
          to,
          subject,
          text,
          html,
        }), 10000);

        try { if (typeof tempTransport.close === 'function') tempTransport.close(); } catch { /* best-effort: ignore on transport close */ }
        console.info('Retry send succeeded', info2 && (info2.messageId || info2.response));
        return info2;
      } catch (e2) {
        lastErr = e2;
        console.error(`Retry ${attempt} failed:`, e2 && e2.message ? e2.message : e2);
        // exponential backoff
        const backoffMs = 500 * Math.pow(2, attempt - 1);
        await new Promise(r => setTimeout(r, backoffMs));
      }
    }

    console.error('All retry attempts failed for password reset email');
    throw lastErr;
  }
}

export async function sendEmailChangeEmail(to, code) {
  const subject = 'Milracle - 更换邮箱验证码';
  const html = buildEmailChangeHtml(code);
  const text = `Milracle 更换邮箱验证码\n\n您的验证码是: ${code}\n有效期: 5 分钟。\n\n如果不是您本人操作，请立即修改密码并忽略此邮件。`;

  if (!transporter) {
    const msg = 'SMTP transporter not configured. Skipping email send.';
    console.warn(msg);
    return { ok: false, skipped: true, message: msg };
  }

  try {
    return await withTimeout(transporter.sendMail({
      from: `"Team Milracle" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      text,
      html,
    }), 10000);
  } catch (e) {
    console.error('Failed to send email change code (timed/errored):', e && e.message ? e.message : e);

    // 与其它邮件一致：失败后尝试一次非连接池发送
    try {
      console.info('Attempting fallback non-pooled send for email change code...');
      const tempTransport = nodemailer.createTransport({
        pool: false,
        host: process.env.EMAIL_HOST,
        port: parseInt(process.env.EMAIL_PORT, 10),
        secure: String(process.env.EMAIL_PORT) === '465',
        auth: {
          user: process.env.EMAIL_USER,
          pass: process.env.EMAIL_PASS,
        },
        tls: { rejectUnauthorized: false },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 8000,
        logger: true,
        debug: true,
      });

      const info2 = await withTimeout(tempTransport.sendMail({
        from: `"Team Milracle" <${process.env.EMAIL_USER}>`,
        to,
        subject,
        text,
        html,
      }), 10000);

      try { if (typeof tempTransport.close === 'function') tempTransport.close(); } catch { /* best-effort: ignore on transport close */ }
      return info2;
    } catch (e2) {
      console.error('Fallback send for email change also failed:', e2 && e2.message ? e2.message : e2);
      throw e;
    }
  }
}

export function isEmailConfigured() {
  return !!(transporter);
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
              <div style="font-size:13px;color:#3b3b47;">验证码 5 分钟内有效。如非本人操作请忽略此邮件。</div>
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
              <div style="font-size:13px;color:#3b3b47;">验证码 5 分钟内有效。如非本人操作请忽略此邮件。</div>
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
              <div style="font-size:13px;color:#3b3b47;">验证码 5 分钟内有效。换绑成功后请使用新邮箱登录。如非本人操作请忽略此邮件。</div>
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
