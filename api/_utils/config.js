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

// fail-closed：绝不回退默认密钥——否则环境变量缺失时任何人可离线伪造任意用户/管理员 JWT
if (!process.env.JWT_SECRET || !String(process.env.JWT_SECRET).trim()) {
  throw new Error('JWT_SECRET is not configured. Refusing to start with an insecure default secret.');
}
export const JWT_SECRET = process.env.JWT_SECRET;

// Web 前端站点源：API 已独立部署（api.xhsr.org.cn），未登录跳转登录页等
// 需要绝对地址的场景从这里取（见 auth.js 的 oauth-authorize）。
export const FRONTEND_ORIGIN = (process.env.FRONTEND_ORIGIN || 'https://milracle.xhsr.org.cn').trim();
export const R2_CONFIG = {
  accountId: process.env.R2_ACCOUNT_ID,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  bucketName: process.env.R2_BUCKET_NAME,
  publicDomain: process.env.R2_PUBLIC_DOMAIN,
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
