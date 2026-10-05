export const name = '11-create-comments'

export const up = async (sql) => {
  await sql`CREATE TABLE IF NOT EXISTS Comments (
    id SERIAL PRIMARY KEY,
    target_type VARCHAR(50) NOT NULL,
    target_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES Users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    edited_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
    deleted BOOLEAN DEFAULT FALSE
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_comments_target ON Comments (target_type, target_id)`;
}

export const down = async (sql) => {
  await sql`DROP TABLE IF EXISTS Comments`;
}
