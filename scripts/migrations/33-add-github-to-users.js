// GitHub 绑定：Users.github_id 唯一（一个 GitHub 账号只能绑一个 Milracle 账号），
// github_username 仅用于设置页展示，登录/绑定以 github_id 为准。
export async function up(sql) {
  await sql`ALTER TABLE Users ADD COLUMN IF NOT EXISTS github_id VARCHAR(64) UNIQUE`;
  await sql`ALTER TABLE Users ADD COLUMN IF NOT EXISTS github_username VARCHAR(100)`;
}

export const down = async (sql) => {
  await sql`ALTER TABLE Users DROP COLUMN IF EXISTS github_username`;
  await sql`ALTER TABLE Users DROP COLUMN IF EXISTS github_id`;
};
