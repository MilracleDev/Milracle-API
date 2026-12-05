export const name = '37-add-performance-indexes';

// 补齐高频只读列表与个人页查询所需的复合排序索引：
//   - scores?action=recent         -> Scores (created_at DESC)
//   - scores?action=user           -> Scores (user_id, created_at DESC)
//   - scores?action=leaderboard    -> Scores (chart_id, score DESC, created_at ASC)
//   - charts?action=list           -> Charts (status, created_at DESC)
//   - user?action=detail / charts  -> Charts (uploader_id, status, created_at DESC)
//   - resource_packs?action=list   -> ResourcePacks (status, download_count DESC) / (status, created_at DESC) / (uploader_id, created_at DESC)
//   - user?action=followers/ing    -> Follows (following_id, created_at DESC) / (follower_id, created_at DESC)
//   - user?action=list             -> Users (created_at DESC)

export const up = async (sql) => {
  await sql`CREATE INDEX IF NOT EXISTS idx_scores_created_at_desc ON Scores (created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_scores_user_created_at ON Scores (user_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_scores_chart_score_created ON Scores (chart_id, score DESC, created_at ASC)`;

  await sql`CREATE INDEX IF NOT EXISTS idx_charts_status_created_at_desc ON Charts (status, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_charts_uploader_status_created ON Charts (uploader_id, status, created_at DESC)`;

  await sql`CREATE INDEX IF NOT EXISTS idx_resourcepacks_status_downloads ON ResourcePacks (status, download_count DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_resourcepacks_status_created_at ON ResourcePacks (status, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_resourcepacks_uploader_created_at ON ResourcePacks (uploader_id, created_at DESC)`;

  await sql`CREATE INDEX IF NOT EXISTS idx_follows_following_created_at ON Follows (following_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_follows_follower_created_at ON Follows (follower_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_users_created_at_desc ON Users (created_at DESC)`;
};

export const down = async (sql) => {
  await sql`DROP INDEX IF EXISTS idx_scores_created_at_desc`;
  await sql`DROP INDEX IF EXISTS idx_scores_user_created_at`;
  await sql`DROP INDEX IF EXISTS idx_scores_chart_score_created`;
  await sql`DROP INDEX IF EXISTS idx_charts_status_created_at_desc`;
  await sql`DROP INDEX IF EXISTS idx_charts_uploader_status_created`;
  await sql`DROP INDEX IF EXISTS idx_resourcepacks_status_downloads`;
  await sql`DROP INDEX IF EXISTS idx_resourcepacks_status_created_at`;
  await sql`DROP INDEX IF EXISTS idx_resourcepacks_uploader_created_at`;
  await sql`DROP INDEX IF EXISTS idx_follows_following_created_at`;
  await sql`DROP INDEX IF EXISTS idx_follows_follower_created_at`;
  await sql`DROP INDEX IF EXISTS idx_users_created_at_desc`;
};
