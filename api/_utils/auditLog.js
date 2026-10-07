// 谱面管理操作审计日志写入 helper。
// 表 ChartAuditLog 由迁移 35-create-chart-audit-log.js 创建。
// 供 charts.js（delete/moderate）与 studio.js（vote/approve-publish）复用。
// detail 支持字符串或对象（对象自动 JSON.stringify 存储，便于 history 统一渲染）。
export async function recordAuditLog(sql, chartId, actorId, action, detail) {
  const detailStr = detail === undefined || detail === null
    ? null
    : (typeof detail === 'object' ? JSON.stringify(detail) : String(detail));
  await sql`
    INSERT INTO ChartAuditLog (chart_id, actor_id, action, detail)
    VALUES (${chartId}, ${actorId}, ${action}, ${detailStr})
  `;
}
