/* eslint-env node */
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

// Load environment variables: prefer .env.local but fall back to .env for CLI/local
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const localEnvPath = path.resolve(__dirname, '../../.env.local');
if (fs.existsSync(localEnvPath)) {
  dotenv.config({ path: localEnvPath });
} else {
  // default .env if present; otherwise rely on actual process.env (e.g., in Vercel)
  dotenv.config();
}

export const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

// Warn if R2 env variables are missing which will cause Forbidden errors from R2
if (!process.env.R2_ACCOUNT_ID || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
  console.warn('R2 credentials or account ID appear to be missing. If you see Forbidden errors, check your R2 environment variables (.env or deployment settings).');
}

export const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME;
export const R2_PUBLIC_DOMAIN = process.env.R2_PUBLIC_DOMAIN;

// Issue a time-limited presigned PUT URL so the browser can upload an object
// directly to R2 without going through the Vercel function body (which is
// capped at 4.5MB -> FUNCTION_PAYLOAD_TOO_LARGE). Default lifetime 10 minutes.
// The ContentType is locked into the signature so the client cannot swap it.
export async function getPresignedPutUrl(key, contentType, expiresIn = 600) {
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    ContentType: contentType,
  });
  return getSignedUrl(r2, command, { expiresIn });
}

// Helper to upload to R2 with better error messages
export async function putObject(params) {
  try {
    return await r2.send(new PutObjectCommand(params));
  } catch (e) {
    // Include as much diagnostic info as reasonable to help debug Forbidden from Cloudflare R2
    const details = {
      name: e && e.name,
      code: e && e.Code,
      message: e && e.message,
      httpStatusCode: e && e.$metadata && e.$metadata.httpStatusCode,
      requestId: e && e.$response && e.$response.requestId,
      meta: e && e.$metadata
    }
    console.error('R2 PutObject error', details);
    // Re-throw with detailed message so calling handler can include it in its response
    const short = `${details.name || ''} ${details.code || ''} ${details.message || ''}`.trim();
    throw new Error(`R2 upload failed: ${short}${details.httpStatusCode ? ' (status ' + details.httpStatusCode + ')' : ''}`);
  }
}

// Runtime URL rewriting helper: if FILE_CDN_DOMAIN is set, replace known R2 public domains with the CDN domain for responses
export function rewritePublicUrl(url) {
  if (!url || typeof url !== 'string') return url;
  const cdn = process.env.FILE_CDN_DOMAIN;
  if (!cdn) return url;

  const candidates = new Set();
  if (process.env.R2_PUBLIC_DOMAIN) candidates.add(process.env.R2_PUBLIC_DOMAIN);
  candidates.add('https://file.starsriverorg.cn');
  candidates.add('http://file.starsriverorg.cn');

  for (const old of candidates) {
    if (!old) continue;
    if (old === cdn) continue;
    if (url.includes(old)) return url.replace(old, cdn);
  }
  return url;
}

export function rewriteUrlsInObject(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const seen = new WeakSet();
  function walk(x) {
    if (!x || typeof x !== 'object' || seen.has(x)) return;
    seen.add(x);
    for (const k of Object.keys(x)) {
      const v = x[k];
      if (typeof v === 'string') {
        x[k] = rewritePublicUrl(v);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === 'object') walk(item);
        }
      } else if (typeof v === 'object') {
        walk(v);
      }
    }
  }
  walk(obj);
  return obj;
}
