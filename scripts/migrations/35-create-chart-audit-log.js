// 谱面全操作审计历史：新建 ChartAuditLog 表。
// 记录 delete/moderate（hide/reject/restore/re-review）以及 studio
// vote/approve-publish 等管理动作，供 charts history 与前端审核记录展示。
// action 用 VARCHAR 而非 enum，便于后续扩展新动作类型。
export const name = '35-create-chart-audit-log'

export async function up(sql) {
  await sql`CREATE TABLE IF NOT EXISTS ChartAuditLog (
    id BIGSERIAL PRIMARY KEY,
    chart_id INTEGER NOT NULL REFERENCES Charts(id) ON DELETE CASCADE,
    actor_id INTEGER REFERENCES Users(id),
    action VARCHAR(50) NOT NULL, -- 'delete' | 'hide' | 'reject' | 'restore' | 're-review' | 'vote' | 'publish_approved' | 'publish_rejected' ...
    detail TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_chart_audit_log_chart ON ChartAuditLog (chart_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_chart_audit_log_created ON ChartAuditLog (created_at)`;
}

export const down = async (sql) => {
  await sql`DROP INDEX IF EXISTS idx_chart_audit_log_created`;
  await sql`DROP INDEX IF EXISTS idx_chart_audit_log_chart`;
  await sql`DROP TABLE IF EXISTS ChartAuditLog`;
};
