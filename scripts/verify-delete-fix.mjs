// 只读验证：确认删除谱面 500 的根因 + 校验修复后的 CTE 语句可被 Postgres 接受。
// 安全措施：
//   1. 全程只用 EXPLAIN（只生成执行计划，不执行、不写数据）与 information_schema 查询；
//   2. 所有 EXPLAIN 里的 id 用 -1（不存在的行），即便误执行也无影响；
//   3. 不发起任何不带 EXPLAIN 的 INSERT/UPDATE/DELETE。
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local', override: true });
process.env.NODE_ENV = 'production';

const { sql } = await import('@vercel/postgres');

console.log('=== 1. 根因确认：sql.begin 是否存在 ===');
console.log('  typeof sql.begin =', typeof sql.begin);
console.log('  typeof sql.query =', typeof sql.query);
console.log('  → sql.begin 不存在 ⇒ sql.begin(...) 抛 TypeError ⇒ 删除/审核谱面 500\n');

console.log('=== 2. 表存在性 ===');
try {
  const { rows } = await sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema='public'
      AND table_name IN ('charts','chartlikes','chartauditlog','chartvotes','replays','tickets')
    ORDER BY table_name
  `;
  console.log('  存在:', rows.map((r) => r.table_name).join(', ') || '(无)');
} catch (e) {
  console.log('  查询失败:', e.message);
}

console.log('\n=== 3. 修复后的删除 CTE —— EXPLAIN（不执行）===');
try {
  const { rows } = await sql.query(
    `EXPLAIN WITH updated AS (
       UPDATE Charts SET status = 'hidden' WHERE id = $1 RETURNING id
     )
     INSERT INTO ChartAuditLog (chart_id, actor_id, action, detail)
     SELECT id, $2, $3, $4 FROM updated
     RETURNING chart_id`,
    [-1, -1, 'delete', 'selftest']
  );
  console.log('  ✅ Postgres 接受该语句，计划首行:');
  console.log('    ', rows[0] && rows[0]['QUERY PLAN']);
} catch (e) {
  console.log('  ❌ 语句被拒绝:', e.message);
}

console.log('\n=== 4. 修复后的审核 CTE（含 re-review 清票）—— EXPLAIN（不执行）===');
try {
  const { rows } = await sql.query(
    `EXPLAIN WITH updated AS (
       UPDATE Charts SET status = $1 WHERE id = $2 RETURNING id
     )
     , cleared AS (
       DELETE FROM ChartVotes WHERE chart_id = $2
     )
     INSERT INTO ChartAuditLog (chart_id, actor_id, action, detail)
     SELECT id, $3, $4, $5 FROM updated
     RETURNING chart_id`,
    ['pending', -1, -1, 're-review', 'selftest']
  );
  console.log('  ✅ Postgres 接受该语句，计划首行:');
  console.log('    ', rows[0] && rows[0]['QUERY PLAN']);
} catch (e) {
  console.log('  ❌ 语句被拒绝:', e.message);
}

console.log('\n=== 5. 合并后的点赞查询 —— EXPLAIN（不执行，纯 SELECT 可直接跑）===');
try {
  const { rows } = await sql`
    SELECT
      (SELECT COUNT(*) FROM chartlikes WHERE chart_id = ${-1})::int AS like_count,
      EXISTS (SELECT 1 FROM chartlikes WHERE chart_id = ${-1} AND user_id = ${-1} LIMIT 1) AS is_liked
  `;
  console.log('  ✅ 返回:', JSON.stringify(rows[0]));
} catch (e) {
  console.log('  ❌ 失败:', e.message);
}

console.log('\n=== 6. user detail 合并 is_following —— 实跑（SELECT，安全）===');
try {
  const { rows } = await sql`
    SELECT id, username,
      (SELECT COUNT(*) FROM Follows f WHERE f.following_id = Users.id)::int AS followers_count,
      EXISTS (SELECT 1 FROM Follows f WHERE f.follower_id = ${-1} AND f.following_id = Users.id) AS is_following
    FROM Users WHERE id = ${-1}
  `;
  console.log('  ✅ 查询可用，返回行数:', rows.length, '(id=-1 无此用户，行为符合预期)');
} catch (e) {
  console.log('  ❌ 失败:', e.message);
}

console.log('\n=== 7. charts 高频过滤字段是否有索引 ===');
try {
  const { rows } = await sql`
    SELECT tablename, indexname, indexdef FROM pg_indexes
    WHERE schemaname='public' AND tablename IN ('charts','chartlikes','follows','replays')
    ORDER BY tablename, indexname
  `;
  const byTable = {};
  for (const r of rows) (byTable[r.tablename] ||= []).push(`${r.indexname}`);
  for (const [t, idx] of Object.entries(byTable)) console.log(`  ${t}:`, idx.join(', '));
  if (!rows.length) console.log('  (未查到索引)');
} catch (e) {
  console.log('  查询失败:', e.message);
}

process.exit(0);
