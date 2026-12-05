import Redis from 'ioredis';
import dotenv from 'dotenv';
import path from 'path';


// Only load dotenv once in non-production to avoid repeated injector logs
if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production' && !process.env.REDIS_URL && !process.env.__DOTENV_LOADED && !globalThis.__MILRACLE_DOTENV_LOADED) {
  // Use quiet: true to suppress dotenv tips repeated by some environments
  dotenv.config({ path: path.resolve(process.cwd(), '.env.local'), quiet: true });
  process.env.__DOTENV_LOADED = '1';
  globalThis.__MILRACLE_DOTENV_LOADED = true;
}

const redisUrl = typeof process !== 'undefined' && process.env ? process.env.REDIS_URL : undefined;
if (redisUrl) {
  try {
    const redacted = redisUrl.replace(/:[^:@]*@/, ':REDACTED@');
    // Only log the detected Redis URL once per process (include pid to help identify multiple processes)
    if (!globalThis.__MILRACLE_REDIS_URL_LOGGED) {
      try { console.info(`Redis URL detected (pid ${process.pid}):`, redacted); } catch { /* best-effort: ignore */ }
      globalThis.__MILRACLE_REDIS_URL_LOGGED = true;
    }
  } catch { /* best-effort: ignore */ }
}
const keyPrefix = process.env.REDIS_KEY_PREFIX || '';

let redis;

function applyHelpers(client) {
  client.key = (k) => (keyPrefix ? `${keyPrefix}${k}` : k);
  return client;
}

// ---------------------------------------------------------------------------
// In-memory fallback
//
// 之前的两份降级实现只提供了 set/get/del/scan/ping/quit，且 set 完全忽略 'NX'，
// 结果：
//   1) 所有 `set(key, '1', 'EX', 30, 'NX')` 限流器永远返回 'OK' → 限流彻底失效；
//   2) tickets 的 incr/expire、cache.js 的 zadd/zcard/zrange/zrem/pipeline 全部
//      TypeError，只能靠调用方 try/catch 兜住，日志里刷满 "is not a function"。
// 这里统一成一份实现，补齐业务实际用到的命令并正确实现 NX/XX 语义。
// 注意：仅用于本地开发 / Redis 不可用时的兜底，进程间不共享，绝不能用于生产多实例。
// ---------------------------------------------------------------------------
function createMemoryRedis() {
  const store = new Map();   // key -> string value
  const expiry = new Map();  // key -> epoch ms
  const zsets = new Map();   // key -> Map(member -> score)

  const isExpired = (k) => {
    const at = expiry.get(k);
    if (at == null) return false;
    if (Date.now() > at) {
      store.delete(k);
      expiry.delete(k);
      return true;
    }
    return false;
  };
  const has = (k) => !isExpired(k) && store.has(k);

  const armExpiry = (k, ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const deadline = Date.now() + ms;
    expiry.set(k, deadline);
    const timer = setTimeout(() => {
      // 只在过期时间未被后续写入覆盖时才删除，避免误删新值
      if (expiry.get(k) === deadline) {
        store.delete(k);
        expiry.delete(k);
      }
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  // set(key, value, ['EX', sec | 'PX', ms] [, 'NX' | 'XX'])
  const set = async (key, value, ...args) => {
    let ttlMs = null;
    let nx = false;
    let xx = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (typeof a !== 'string') continue;
      const opt = a.toUpperCase();
      if (opt === 'EX') {
        ttlMs = Number(args[i + 1]) * 1000;
      } else if (opt === 'PX') {
        ttlMs = Number(args[i + 1]);
      } else if (opt === 'EXAT') {
        ttlMs = Number(args[i + 1]) * 1000 - Date.now();
      } else if (opt === 'NX') {
        nx = true;
      } else if (opt === 'XX') {
        xx = true;
      }
    }

    const existed = has(key);
    if (nx && existed) return null;   // ioredis: NX 未设置成功返回 null
    if (xx && !existed) return null;

    store.set(key, String(value));
    expiry.delete(key);
    if (ttlMs != null) armExpiry(key, ttlMs);
    return 'OK';
  };

  const get = async (key) => (has(key) ? store.get(key) : null);

  const del = async (...keys) => {
    let n = 0;
    for (const k of keys) {
      if (store.delete(k)) n++;
      expiry.delete(k);
    }
    return n;
  };

  const exists = async (...keys) => {
    let n = 0;
    for (const k of keys) if (has(k)) n++;
    return n;
  };

  const incr = async (key) => {
    const cur = has(key) ? Number(store.get(key)) : 0;
    const next = (Number.isFinite(cur) ? cur : 0) + 1;
    store.set(key, String(next));
    return next;
  };

  const decr = async (key) => {
    const cur = has(key) ? Number(store.get(key)) : 0;
    const next = (Number.isFinite(cur) ? cur : 0) - 1;
    store.set(key, String(next));
    return next;
  };

  const expire = async (key, seconds) => (has(key) ? (armExpiry(key, Number(seconds) * 1000), 1) : 0);

  const ttl = async (key) => {
    if (!has(key)) return -2;
    const at = expiry.get(key);
    if (at == null) return -1;
    return Math.max(0, Math.ceil((at - Date.now()) / 1000));
  };

  const mget = async (...keys) => keys.map((k) => (has(k) ? store.get(k) : null));

  const zset = (key) => {
    if (!zsets.has(key)) zsets.set(key, new Map());
    return zsets.get(key);
  };
  const zadd = async (key, score, member) => {
    const z = zset(key);
    const isNew = !z.has(String(member));
    z.set(String(member), Number(score));
    return isNew ? 1 : 0;
  };
  const zrem = async (key, ...members) => {
    const z = zset(key);
    let n = 0;
    for (const m of members) if (z.delete(String(m))) n++;
    return n;
  };
  const zcard = async (key) => zset(key).size;
  const zrange = async (key, start, stop) => {
    const sorted = [...zset(key).entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
    const end = stop < 0 ? sorted.length + stop + 1 : stop + 1;
    return sorted.slice(start, end);
  };

  // 最小 pipeline：收集命令后顺序执行，返回 [[err, result], ...]
  const pipeline = () => {
    const queue = [];
    const api = {
      // 直接透传已知命令
      set: (key, value, ...args) => { queue.push(() => set(key, value, ...args)); return api; },
      del: (...keys) => { queue.push(() => del(...keys)); return api; },
      zadd: (key, score, member) => { queue.push(() => zadd(key, score, member)); return api; },
      zcard: (key) => { queue.push(() => zcard(key)); return api; },
      zrem: (key, ...members) => { queue.push(() => zrem(key, ...members)); return api; },
      exec: async () => {
        const out = [];
        for (const run of queue) {
          try {
            out.push([null, await run()]);
          } catch (e) {
            out.push([e, undefined]);
          }
        }
        queue.length = 0;
        return out;
      },
    };
    return api;
  };

  // ioredis: scan(cursor, 'MATCH', pattern, 'COUNT', n) -> [cursor, keys]
  const scan = async (cursor = '0', cmd, pattern, countCmd, count) => {
    const pat = typeof pattern === 'string' ? pattern : '*';
    const regex = new RegExp('^' + pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    const keys = [];
    for (const k of store.keys()) {
      if (has(k) && regex.test(k)) keys.push(k);
    }
    return ['0', keys];
  };

  const keys = async (pattern = '*') => {
    const [, found] = await scan('0', 'MATCH', pattern, 'COUNT', 1000);
    return found;
  };

  return {
    set, get, del, exists, incr, decr, expire, ttl, mget,
    zadd, zrem, zcard, zrange,
    pipeline, scan, keys,
    ping: async () => 'PONG',
    quit: async () => null,
    get status() { return 'ready'; },
  };
}

// 稳定导出门面：所有调用方经此访问「当前客户端」。
// 启动 ping 失败时运行期会把 `redis` 换成内存实现——若直接 export 模块级变量，
// 模块求值时已把 ioredis 客户端按值捕获，运行期替换不会生效（日志却谎称已降级）。
// Proxy 全量转发，调用方使用的任意 ioredis 方法（incr/expire/scan/...）都兼容。
const redisFacade = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'key') return (k) => (keyPrefix ? `${keyPrefix}${k}` : k);
    const client = redis;
    const value = client ? client[prop] : undefined;
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

if (redisUrl && redisUrl !== 'database_provisioning_in_progress') {
  const isDev = typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production';

  // Reuse a single client across module reloads / HMR (helps avoid duplicate connections)
  if (!globalThis.__milracle_redis_client) {
    const tlsEnabled = redisUrl.startsWith('rediss://') || process.env.REDIS_TLS === 'true';

    const redisOptions = {
      // enable offline queue to avoid "Stream isn't writeable" when issuing commands before ready
      enableOfflineQueue: true,
      maxRetriesPerRequest: isDev ? 2 : 1,
      connectTimeout: process.env.REDIS_CONNECT_TIMEOUT ? parseInt(process.env.REDIS_CONNECT_TIMEOUT, 10) : (isDev ? 5000 : 3000),
      // slightly more conservative backoff in production to avoid reconnect storms
      retryStrategy: (times) => Math.min(times * (isDev ? 200 : 100), 5000),
      // keep socket alive to avoid frequent TCP reconnects
      socket: {
        keepAlive: 60000,
      },
      // enable auto pipelining to improve throughput under high concurrency
      enableAutoPipelining: true,
      // ensure subscriptions and unfulfilled commands are handled across reconnects
      autoResubscribe: true,
      autoResendUnfulfilledCommands: true,
      // optional hook to decide whether to reconnect on specific errors
      reconnectOnError: (err) => {
        try {
          const message = (err && (err.message || '')).toString();
          if (message.includes('READONLY') || message.includes('ECONNRESET') || message.includes('TLS')) return true;
        } catch { /* best-effort: ignore */ }
        return true; // default to reconnect for most errors
      },
    };

    if (tlsEnabled) redisOptions.tls = {};

    globalThis.__milracle_redis_client = new Redis(redisUrl, redisOptions);

    // Instrument reconnect bursts and surface warnings when bursts occur
    try {
      if (!globalThis.__milracle_redis_reconnects) globalThis.__milracle_redis_reconnects = { count: 0, lastBurstAt: 0 };
    } catch { /* best-effort: ignore */ }

    applyHelpers(globalThis.__milracle_redis_client);

    globalThis.__milracle_redis_client.on('reconnecting', (delay) => {
      try {
        globalThis.__milracle_redis_reconnects.count++;
        const now = Date.now();
        if (now - globalThis.__milracle_redis_reconnects.lastBurstAt > 60_000) {
          globalThis.__milracle_redis_reconnects.count = 1;
          globalThis.__milracle_redis_reconnects.lastBurstAt = now;
        }
        // Log a warning for every 10th reconnect within a burst window
        if (globalThis.__milracle_redis_reconnects.count % 10 === 0) {
          console.warn('Redis reconnecting (burst): count=', globalThis.__milracle_redis_reconnects.count, 'delay=', delay);
        }
      } catch { /* best-effort: ignore */ }
    });

    globalThis.__milracle_redis_client.on('error', (err) => {
      try {
        console.error('Redis client error:', err && err.message ? err.message : err);
      } catch { /* ignore */ }
    });

    globalThis.__milracle_redis_client.on('connect', () => {
      try {
        console.info(`Redis client: connect event (pid ${process.pid})`);
      } catch { /* ignore */ }
    });
    globalThis.__milracle_redis_client.on('ready', () => {
      try { console.info(`Redis client: ready (pid ${process.pid})`); } catch { /* ignore */ }
    });
    globalThis.__milracle_redis_client.on('end', () => {
      try { console.info(`Redis client: end (pid ${process.pid})`); } catch { /* ignore */ }
    });
    globalThis.__milracle_redis_client.on('close', () => {
      try { console.warn(`Redis client: close (pid ${process.pid})`); } catch { /* ignore */ }
    });
  }

  redis = globalThis.__milracle_redis_client;

  // Only run startup ping once per process
  if (!globalThis.__milracle_redis_ping_started) {
    globalThis.__milracle_redis_ping_started = true;
    (async () => {
      try {
        const pong = await redis.ping();
        if (!globalThis.__milracle_redis_ping_logged) {
          console.info('Redis ping:', pong);
          globalThis.__milracle_redis_ping_logged = true;
        }
        applyHelpers(redis);

        // Keyspace notifications open a second Redis connection (`duplicate()`) and send
        // `CONFIG SET` on every cold start, which causes ECONNRESET / connection pressure
        // on managed Redis in serverless environments. Only enable when explicitly opted in.
        if (process.env.REDIS_ENABLE_KEYSPACE_CLEANUP === 'true') {
          (async () => {
            try {
              await redis.config('SET', 'notify-keyspace-events', 'Ex');
              const sub = redis.duplicate();
              await sub.psubscribe('__keyevent@*__:expired');
              sub.on('pmessage', async (pattern, channel, message) => {
                try {
                  const key = message;
                  const keyPrefix = process.env.REDIS_KEY_PREFIX || '';
                  const keyWithoutPrefix = keyPrefix && key.startsWith(keyPrefix) ? key.slice(keyPrefix.length) : key;

                  if (keyWithoutPrefix.startsWith('verify:')) {
                    const email = keyWithoutPrefix.split(':')[1];
                    try {
                      await import('@vercel/postgres').then(m => m.sql`DELETE FROM VerificationCodes WHERE email = ${email}`);
                      console.info('Deleted VerificationCodes for expired key', email);
                    } catch (e) {
                      console.warn('Failed to delete VerificationCodes row for expired verify key', email, e && e.message ? e.message : e);
                    }
                  } else if (keyWithoutPrefix.startsWith('pwreset:')) {
                    const email = keyWithoutPrefix.split(':')[1];
                    try {
                      await import('@vercel/postgres').then(m => m.sql`DELETE FROM PasswordResetCodes WHERE email = ${email}`);
                      console.info('Deleted PasswordResetCodes for expired key', email);
                    } catch (e) {
                      console.warn('Failed to delete PasswordResetCodes row for expired pwreset key', email, e && e.message ? e.message : e);
                    }
                  }
                } catch (e) {
                  console.warn('Error handling expired key event', e && e.message ? e.message : e);
                }
              });
            } catch (e) {
              console.warn('Could not enable or subscribe to keyspace notifications for expired events. Falling back to periodic cleanup. Error:', e && e.message ? e.message : e);

              // Periodic cleanup: run every 5 minutes to remove expired DB rows
              const cleanupTimer = setInterval(async () => {
                try {
                  await import('@vercel/postgres').then(m => m.sql`DELETE FROM VerificationCodes WHERE expires_at <= NOW()`);
                  await import('@vercel/postgres').then(m => m.sql`DELETE FROM PasswordResetCodes WHERE expires_at <= NOW()`);
                  console.info('Periodic cleanup executed for expired verification/reset codes');
                } catch (err) {
                  console.warn('Periodic cleanup failed', err && err.message ? err.message : err);
                }
              }, 5 * 60 * 1000);
              if (cleanupTimer && typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
            }
          })();
        }

      } catch (e) {
        console.warn('Redis ping failed at startup, switching to in-memory fallback:', e && e.message ? e.message : e);
        redis = createMemoryRedis();
        applyHelpers(redis);
      }
    })();
  }
} else {
  console.warn('Redis URL not configured or provisioning. Using in-memory fallback (NOT FOR PRODUCTION).');
  redis = createMemoryRedis();
  applyHelpers(redis);
}


export default redisFacade;
