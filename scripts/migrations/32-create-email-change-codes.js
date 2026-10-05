// 更换邮箱的一次性验证码。
// 单独建表（不复用 VerificationCodes）：后者以 email 为主键，与注册验证码
// 共用会互相覆盖；换绑码绑定到发起换绑的 user_id，校验时要求二者匹配。
export async function up(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS EmailChangeCodes (
      email VARCHAR(255) PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES Users(id) ON DELETE CASCADE,
      code VARCHAR(16) NOT NULL,
      expires_at TIMESTAMP NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_email_change_codes_user ON EmailChangeCodes(user_id)`;
}

export const down = async (sql) => {
  await sql`DROP TABLE IF EXISTS EmailChangeCodes`;
};
