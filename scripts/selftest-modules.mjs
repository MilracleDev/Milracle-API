import fs from 'node:fs';
import path from 'node:path';

// 一次性静态自检：验证所有 handler / util 模块可被加载且导出正确。
// 目的：抓 node --check 抓不到的问题（import 路径错、导出名不匹配、模块级副作用抛错）。
process.env.JWT_SECRET = process.env.JWT_SECRET || 'selftest-placeholder';
process.env.NODE_ENV = 'production';

// Guard Vercel Hobby 12-function deployment limit automatically.
const v2Dir = path.resolve(import.meta.dirname, '../api/v2');
const v2Files = fs.readdirSync(v2Dir).filter((f) => f.endsWith('.js') && !f.startsWith('_'));
if (v2Files.length > 12) {
  console.error(`❌ api/v2 has ${v2Files.length} serverless functions (Vercel Hobby cap is 12): ${v2Files.join(', ')}`);
  process.exit(1);
}
console.log(`✅ Serverless function count: ${v2Files.length}/12`);

const handlers = ['auth', 'user', 'charts', 'scores', 'records', 'resource_packs',
  'studio', 'tickets', 'content', 'admin', 'upload', 'convert-zip'];
const utils = ['redis', 'cache', 'localCache', 'respond', 'config', 'http', 'auth',
  'email', 'emailValidation', 'roomsHandler',
  'logger', 'db', 'chartCache', 'scoreCache', 'auditLog', 'r2', 'timing', 'milracleCrypto', 'mrp', 'asar'];

let bad = 0;
for (const f of handlers) {
  try {
    const m = await import(`../api/v2/${f}.js`);
    if (typeof m.default !== 'function') { console.log(`⚠️  ${f}: default 不是函数 (${typeof m.default})`); bad++; }
    else console.log(`✅ ${f}`);
  } catch (e) { console.log(`❌ ${f}: ${String(e.message).split('\n')[0]}`); bad++; }
}
for (const f of utils) {
  try { await import(`../api/_utils/${f}.js`); console.log(`✅ _utils/${f}`); }
  catch (e) { console.log(`❌ _utils/${f}: ${String(e.message).split('\n')[0]}`); bad++; }
}
console.log(bad === 0 ? '\n所有模块加载正常' : `\n${bad} 个模块有问题`);
process.exit(bad === 0 ? 0 : 1);
