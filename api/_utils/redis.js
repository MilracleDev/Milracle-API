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
      maxRetriesPerRequest: isDev ? 5 : 1,
      connectTimeout: process.env.REDIS_CONNECT_TIMEOUT ? parseInt(process.env.REDIS_CONNECT_TIMEOUT, 10) : (isDev ? 10000 : 5000),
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

        // Try to enable keyspace notifications for expired events and subscribe to them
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
            setInterval(async () => {
              try {
                await import('@vercel/postgres').then(m => m.sql`DELETE FROM VerificationCodes WHERE expires_at <= NOW()`);
                await import('@vercel/postgres').then(m => m.sql`DELETE FROM PasswordResetCodes WHERE expires_at <= NOW()`);
                console.info('Periodic cleanup executed for expired verification/reset codes');
              } catch (err) {
                console.warn('Periodic cleanup failed', err && err.message ? err.message : err);
              }
            }, 5 * 60 * 1000);
          }
        })();

      } catch (e) {
        console.warn('Redis ping failed at startup, switching to in-memory fallback:', e && e.message ? e.message : e);

        const store = new Map();
        redis = {
          set: async (key, value, mode, duration) => {
            store.set(key, value);
            if (mode === 'EX' && typeof duration === 'number') {
              setTimeout(() => store.delete(key), duration * 1000);
            }
            return 'OK';
          },
          get: async (key) => store.get(key),
          del: async (...keys) => {
            let deleted = 0;
            for (const k of keys) {
              if (store.delete(k)) deleted++;
            }
            return deleted;
          },
          // eslint-disable-next-line no-unused-vars -- in-memory scan stub mirrors ioredis signature; only pattern is used
          scan: async (cursor = '0', cmd, pattern) => {
            const keys = [];
            const pat = typeof pattern === 'string' ? pattern : '*';
            const regex = new RegExp('^' + pat.replace(/\*/g, '.*') + '$');
            for (const k of store.keys()) {
              if (regex.test(k)) keys.push(k);
            }
            return ['0', keys];
          },
          ping: async () => 'PONG',
          quit: async () => null,
        };
        applyHelpers(redis);
      }
    })();
  }
} else {
  console.warn('Redis URL not configured or provisioning. Using in-memory fallback (NOT FOR PRODUCTION).');




  const store = new Map();
  redis = {

    set: async (key, value, mode, duration) => {
      store.set(key, value);
      if (mode === 'EX' && typeof duration === 'number') {
        setTimeout(() => store.delete(key), duration * 1000);
      }
      return 'OK';
    },
    get: async (key) => store.get(key),

    del: async (...keys) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted++;
      }
      return deleted;
    },


    // eslint-disable-next-line no-unused-vars -- in-memory scan stub mirrors ioredis signature; only pattern is used
    scan: async (cursor = '0', cmd, pattern) => {

      const keys = [];
      const pat = typeof pattern === 'string' ? pattern : '*';

      const regex = new RegExp('^' + pat.replace(/\*/g, '.*') + '$');
      for (const k of store.keys()) {
        if (regex.test(k)) keys.push(k);
      }
      return ['0', keys];
    },

    ping: async () => 'PONG',
    quit: async () => null,
  };

  applyHelpers(redis);
}


export default redisFacade;
