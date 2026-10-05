export const name = '16-create-chart-likes'

export const up = async (sql) => {
  // Create chartlikes table to track user likes for charts
  // Using lowercase to match PostgreSQL's default behavior
  await sql`
    CREATE TABLE IF NOT EXISTS chartlikes (
      chart_id INTEGER NOT NULL REFERENCES charts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (chart_id, user_id)
    );
  `;
  
  // Create index for faster lookups
  await sql`
    CREATE INDEX IF NOT EXISTS idx_chart_likes_chart ON chartlikes (chart_id);
  `;
  
  await sql`
    CREATE INDEX IF NOT EXISTS idx_chart_likes_user ON chartlikes (user_id);
  `;
}

export const down = async (sql) => {
  await sql`DROP TABLE IF EXISTS chartlikes`;
}

