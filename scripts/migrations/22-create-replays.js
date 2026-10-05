export async function up(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS Replays (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES Users(id) ON DELETE CASCADE,
      chart_id INTEGER,
      chart_hash TEXT,
      username TEXT,
      game_user_id TEXT,
      chart_env TEXT,
      game_version TEXT,
      modifiers TEXT,
      grade TEXT,
      score BIGINT,
      score_accuracy NUMERIC,
      score_exact_count BIGINT,
      score_perfect_count BIGINT,
      score_great_count BIGINT,
      score_good_count BIGINT,
      score_bad_count BIGINT,
      score_miss_count BIGINT,
      score_fracture_exact_count BIGINT,
      score_fracture_miss_count BIGINT,
      played_at TEXT,
      extra_info TEXT,
      online_id TEXT,
      record_url TEXT,
      hit_objects_url TEXT,
      input_trace_url TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, chart_hash)
    )
  `;
}