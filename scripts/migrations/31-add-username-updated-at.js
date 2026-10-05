// 用户名每年仅允许修改一次：记录最近一次改名时间。
// user.js 的 action=update 用它做冷却期校验，前端据此显示当年剩余可修改次数。
export async function up(sql) {
  await sql`ALTER TABLE Users ADD COLUMN IF NOT EXISTS username_updated_at TIMESTAMP`;
}

export const down = async (sql) => {
  await sql`ALTER TABLE Users DROP COLUMN IF EXISTS username_updated_at`;
};
