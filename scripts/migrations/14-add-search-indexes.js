export const name = '14-add-search-indexes'

export const up = async (sql) => {
  // Enable trgm extension for faster ILIKE searches
  await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`

  // Indexes to speed up common queries
  await sql`CREATE INDEX IF NOT EXISTS idx_charts_status_created_at ON Charts (status, created_at)`
  await sql`CREATE INDEX IF NOT EXISTS idx_charts_created_at ON Charts (created_at)`
  await sql`CREATE INDEX IF NOT EXISTS idx_chartvotes_chart_id_vote ON ChartVotes (chart_id, vote)`

  // GIN trigram indexes for ILIKE searches on title/artist/username
  await sql`CREATE INDEX IF NOT EXISTS idx_charts_title_trgm ON Charts USING gin (title gin_trgm_ops)`
  await sql`CREATE INDEX IF NOT EXISTS idx_charts_artist_trgm ON Charts USING gin (artist gin_trgm_ops)`
  await sql`CREATE INDEX IF NOT EXISTS idx_users_username_trgm ON Users USING gin (username gin_trgm_ops)`
}

export const down = async (sql) => {
  await sql`DROP INDEX IF EXISTS idx_charts_title_trgm`
  await sql`DROP INDEX IF EXISTS idx_charts_artist_trgm`
  await sql`DROP INDEX IF EXISTS idx_users_username_trgm`
  await sql`DROP INDEX IF EXISTS idx_chartvotes_chart_id_vote`
  await sql`DROP INDEX IF EXISTS idx_charts_created_at`
  await sql`DROP INDEX IF EXISTS idx_charts_status_created_at`
}
