import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env first
dotenv.config();
// Then load .env.local to override if it exists
const localEnvPath = path.resolve(__dirname, '../../.env.local');
if (fs.existsSync(localEnvPath)) {
  dotenv.config({ path: localEnvPath, override: true });
}

// fail-closed：绝不回退默认密钥——否则环境变量缺失时任何人可离线伪造任意用户/管理员 JWT。
//
// 但这里不再在「模块加载期」直接 throw：config.js 被几乎所有端点导入，包括完全公开的
// announcements / charts 列表。模块级 throw 会把「某个环境变量没配好」放大成全站 500，
// 且 Vercel 日志里只剩一句模糊的模块初始化错误，极难定位。
//
// 改为「加载期告警 + 使用期失败」：密钥缺失时 jwt.sign / jwt.verify 必定抛错
// （"secretOrPrivateKey must have a value"），鉴权链路依然 fail-closed，
// 但公开接口不会被连带打挂，问题也能精确定位到鉴权调用处。
if (!process.env.JWT_SECRET || !String(process.env.JWT_SECRET).trim()) {
  console.error(
    '[config] JWT_SECRET is not configured. Authentication will fail closed: ' +
    'every jwt.sign / jwt.verify call will throw until this is fixed.'
  );
}
export const JWT_SECRET = process.env.JWT_SECRET;

// Web 前端站点源：API 已独立部署（api.xhsr.org.cn），未登录跳转登录页等
// 需要绝对地址的场景从这里取（见 auth.js 的 oauth-authorize）。
export const FRONTEND_ORIGIN = (process.env.FRONTEND_ORIGIN || 'https://milracle.xhsr.org.cn').trim();
// 与 FRONTEND_ORIGIN 同理：Vercel 控制台粘贴的值不会经过 dotenv trim，
// 尾随空格会让 endpoint / 公开链接整体失效。
export const R2_CONFIG = {
  accountId: (process.env.R2_ACCOUNT_ID || '').trim(),
  accessKeyId: (process.env.R2_ACCESS_KEY_ID || '').trim(),
  secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || '').trim(),
  bucketName: (process.env.R2_BUCKET_NAME || '').trim(),
  publicDomain: (process.env.R2_PUBLIC_DOMAIN || '').trim(),
};

export const MILKLOUD_CONFIG = {
  clientId: (process.env.MILKLOUD_CLIENT_ID || 'milracle').trim(),
  clientSecret: (process.env.MILKLOUD_CLIENT_SECRET || '').trim(),
  issuer: (process.env.MILKLOUD_ISSUER || 'https://milkloud.milthm.cn/api/oidc').trim(),
  authUrl: (process.env.MILKLOUD_AUTH_URL || 'https://milkloud.milthm.cn/api/oidc/authorize').trim(),
  tokenUrl: (process.env.MILKLOUD_TOKEN_URL || 'https://milkloud.milthm.cn/api/oidc/oauth/token').trim(),
  userinfoUrl: (process.env.MILKLOUD_USERINFO_URL || 'https://milkloud.milthm.cn/api/oidc/userinfo').trim(),
  redirectUri: (process.env.MILKLOUD_REDIRECT_URI || 'https://milracle.xhsr.org.cn/milkloud').trim()
};

// GitHub OAuth App（github-login / github-callback）
// redirectUri 必须与 GitHub App 后台登记的回调 URL 完全一致
export const GITHUB_CONFIG = {
  clientId: (process.env.GITHUB_CLIENT_ID || '').trim(),
  clientSecret: (process.env.GITHUB_CLIENT_SECRET || '').trim(),
  redirectUri: (process.env.GITHUB_REDIRECT_URI || 'https://milracle.xhsr.org.cn/auth/github').trim()
};
