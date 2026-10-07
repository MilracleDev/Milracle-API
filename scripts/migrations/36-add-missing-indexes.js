export const name = '36-add-missing-indexes'

// 补高频查询路径上缺失的索引。
//
// 背景：14-add-search-indexes 只覆盖了谱面搜索与状态筛选，但以下路径一直是裸 Seq Scan：
//   - user?action=detail / charts?uploader_id=  → charts.uploader_id
//   - user?action=followers / followers_count    → follows.following_id（主键只以 follower_id 为前缀）
//   - records?action=getsong|getall              → replays.user_id / chart_id / chart_hash
//   - scores?action=leaderboard|user             → scores.chart_id / user_id
//   - content?type=comments                      → comments(target_type, target_id) / user_id
//   - tickets?action=list|detail                 → tickets.reporter_id / status、ticketmessages.ticket_id
//
// 当前数据量小（charts 7 行 / users 170 行 / follows 18 行）时 Seq Scan 反而更快，
// 所以这不是当下的性能瓶颈；但随着数据增长这些列会成为首批慢查询来源，
// 这里提前补齐。全部 IF NOT EXISTS，可安全重复执行。

export const up = async (sql) => {
  // 谱面：按上传者取列表（用户主页、charts?uploader_id=）
  await sql`CREATE INDEX IF NOT EXISTS idx_charts_uploader_id ON Charts (uploader_id)`

  // 关注关系：主键是 (follower_id, following_id)，只覆盖 follower_id 前缀；
  // 反向（查粉丝/粉丝数）需要独立的 following_id 索引
  await sql`CREATE INDEX IF NOT EXISTS idx_follows_following_id ON Follows (following_id)`

  // 游玩记录：按用户取列表 + 按谱面/谱面 hash 取列表与上限清理
  await sql`CREATE INDEX IF NOT EXISTS idx_replays_user_id ON Replays (user_id, created_at DESC)`
  await sql`CREATE INDEX IF NOT EXISTS idx_replays_chart_id ON Replays (chart_id)`
  await sql`CREATE INDEX IF NOT EXISTS idx_replays_chart_hash ON Replays (chart_hash)`

  // 成绩：排行榜按谱面、个人成绩按用户
  await sql`CREATE INDEX IF NOT EXISTS idx_scores_chart_id ON Scores (chart_id)`
  await sql`CREATE INDEX IF NOT EXISTS idx_scores_user_id ON Scores (user_id)`

  // 评论：按目标取列表 + 按用户取列表
  await sql`CREATE INDEX IF NOT EXISTS idx_comments_target ON Comments (target_type, target_id)`
  await sql`CREATE INDEX IF NOT EXISTS idx_comments_user_id ON Comments (user_id)`

  // 工单：列表（按报告人 / 按状态）与详情（按工单取消息）
  await sql`CREATE INDEX IF NOT EXISTS idx_tickets_reporter_id ON Tickets (reporter_id)`
  await sql`CREATE INDEX IF NOT EXISTS idx_tickets_status ON Tickets (status)`
  await sql`CREATE INDEX IF NOT EXISTS idx_ticketmessages_ticket_id ON TicketMessages (ticket_id)`
}

export const down = async (sql) => {
  await sql`DROP INDEX IF EXISTS idx_charts_uploader_id`
  await sql`DROP INDEX IF EXISTS idx_follows_following_id`
  await sql`DROP INDEX IF EXISTS idx_replays_user_id`
  await sql`DROP INDEX IF EXISTS idx_replays_chart_id`
  await sql`DROP INDEX IF EXISTS idx_replays_chart_hash`
  await sql`DROP INDEX IF EXISTS idx_scores_chart_id`
  await sql`DROP INDEX IF EXISTS idx_scores_user_id`
  await sql`DROP INDEX IF EXISTS idx_comments_target`
  await sql`DROP INDEX IF EXISTS idx_comments_user_id`
  await sql`DROP INDEX IF EXISTS idx_tickets_reporter_id`
  await sql`DROP INDEX IF EXISTS idx_tickets_status`
  await sql`DROP INDEX IF EXISTS idx_ticketmessages_ticket_id`
}
