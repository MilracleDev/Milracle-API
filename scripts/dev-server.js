/* eslint-env node */
/**
 * 本地开发服务器：在 Node 原生 http 上模拟 Vercel Functions 的调用约定，
 * 不依赖 vercel CLI。
 *
 *   node scripts/dev-server.js            # http://localhost:3000
 *   PORT=4000 node scripts/dev-server.js
 *
 * 行为对齐 Vercel Node Runtime：
 *   - 路由 /api/<...> → <repo>/api/<...>.js（以 _ 开头的目录/文件不暴露）
 *   - JSON / urlencoded 请求体预解析为 req.body
 *   - `export const config = { api: { bodyParser: false } }` 的 handler 保留原始流
 *   - res.status() / res.json() / res.send() / res.redirect() 兼容层
 *   - CORS 由各 handler 的 applyCors 处理（服务器仅兜底 ACAO）
 *
 * 注意：ESM 模块会缓存，修改后端代码后需重启本进程。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.resolve(import.meta.dirname, '..');
const API_ROOT = path.join(ROOT, 'api');
const PORT = Number(process.env.PORT) || 3000;

// 与 api/_utils/config.js 相同的加载顺序：.env → .env.local（覆盖）
dotenv.config({ path: path.join(ROOT, '.env') });
const localEnv = path.join(ROOT, '.env.local');
if (fs.existsSync(localEnv)) dotenv.config({ path: localEnv, override: true });

// 开发服务器不因单个请求异常退出
process.on('uncaughtException', (err) => console.error('[dev] uncaught exception:', err));
process.on('unhandledRejection', (err) => console.error('[dev] unhandled rejection:', err));

const moduleCache = new Map();

async function loadModule(routeName) {
  const segments = String(routeName).split('/').filter(Boolean);
  if (!segments.length) return null;
  if (segments.some((s) => s === '..' || s.startsWith('_'))) return null;
  const file = path.join(API_ROOT, ...segments) + '.js';
  const abs = path.resolve(file);
  if (!abs.startsWith(API_ROOT + path.sep)) return null;
  if (!fs.existsSync(abs)) return null;
  const url = pathToFileURL(abs).href;
  if (!moduleCache.has(url)) moduleCache.set(url, import(url));
  return moduleCache.get(url);
}

function parseQuery(searchParams) {
  const query = {};
  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  }
  return query;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function installResponseHelpers(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
    return res;
  };
  res.send = (body) => {
    if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return res.json(body);
    res.end(body === undefined ? '' : body);
    return res;
  };
  res.redirect = (a, b) => {
    if (typeof a === 'number') {
      res.statusCode = a;
      res.setHeader('Location', b);
    } else {
      res.statusCode = 302;
      res.setHeader('Location', a);
    }
    res.end();
    return res;
  };
}

const server = http.createServer(async (req, res) => {
  installResponseHelpers(res);
  const started = Date.now();
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  res.on('finish', () => {
    console.log(`${req.method} ${url.pathname}${url.search} -> ${res.statusCode} (${Date.now() - started}ms)`);
  });

  // 兜底 CORS（handler 内部的 applyCors 已设置，这里保证未知路由/异常也有头）
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (url.pathname === '/' || url.pathname === '/health') {
    return res.status(200).json({ service: 'milracle-api', ok: true, api: '/api/v2/<resource>' });
  }

  if (!url.pathname.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }

  let routeName = url.pathname.slice('/api/'.length);
  const rewrittenQuery = {};
  if (routeName === 'v2/rooms') {
    routeName = 'v2/scores';
    rewrittenQuery.__route = 'rooms';
  }

  let mod;
  try {
    mod = await loadModule(routeName);
  } catch (err) {
    console.error('[dev] failed to load handler:', err);
    return res.status(500).json({ error: 'Handler load failed', detail: String((err && err.message) || err) });
  }
  if (!mod || typeof mod.default !== 'function') {
    return res.status(404).json({ error: 'Not found' });
  }

  req.query = { ...parseQuery(url.searchParams), ...rewrittenQuery };
  req.body = undefined;

  const contentType = String(req.headers['content-type'] || '');
  const bodyParserDisabled = !!(mod.config && mod.config.api && mod.config.api.bodyParser === false);
  const isMultipart = /multipart\/form-data/i.test(contentType);

  if (!bodyParserDisabled && !isMultipart) {
    try {
      const raw = await readBody(req);
      if (raw.length) {
        if (contentType.includes('application/json')) {
          try {
            req.body = JSON.parse(raw.toString('utf8'));
          } catch {
            req.body = {};
          }
        } else if (contentType.includes('application/x-www-form-urlencoded')) {
          req.body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
        } else {
          req.body = {};
        }
      } else {
        req.body = {};
      }
    } catch (err) {
      console.error('[dev] body read failed:', err);
      return res.status(400).json({ error: 'Invalid request body' });
    }
  }

  try {
    await mod.default(req, res);
    if (!res.writableEnded) res.end();
  } catch (err) {
    console.error('[dev] handler error:', err);
    if (!res.headersSent) return res.status(500).json({ error: 'Internal Server Error' });
  }
});

server.listen(PORT, () => {
  console.log(`Milracle API (local dev) listening on http://localhost:${PORT}`);
  console.log(`routes: /api/v2/<resource>?action=...   repo: ${ROOT}`);
});
