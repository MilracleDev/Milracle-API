/* eslint-env node */
import { sql } from '@vercel/postgres';
import { verifyToken, isModerator } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';
import redis from '../_utils/redis.js';
import { applyCors } from '../_utils/http.js';
import { attachTiming } from '../_utils/timing.js';

// Handle ticket/report endpoints:
//   /api/v2/tickets?action=create|list|detail|reply|claim|resolve|reject|stats
//
// 权限模型：
//   - 任意登录用户：create（举报 用户/谱面/资源包，或发起通用工单）、list(scope=mine)、detail/reply（仅自己的单）
//   - 版主及以上（admin / moderator）：list(scope=all)、claim、resolve、reject、stats、内部备注
//     （reviewer 仅承担谱面/资源包审核，不处理工单）
//   - 工单超过一年无任何版主动作时自动关闭（cron + 详情惰性兜底）

const REPORT_TYPES = ['report_user', 'report_chart', 'report_resource_pack'];
const TICKET_TYPES = [...REPORT_TYPES, 'general'];
const STATUSES = ['open', 'in_progress', 'resolved', 'rejected', 'auto_closed'];
const TERMINAL_STATUSES = ['resolved', 'rejected', 'auto_closed'];
const MAX_PAGE_SIZE = 200;
const DAILY_CREATE_LIMIT = 10;
const MAX_CONTENT_LENGTH = 5000;
const MAX_ATTACHMENTS = 10;
const AUTO_CLOSE_REASON = '逾期一年未响应，自动关闭';

const TARGET_TYPE_BY_REPORT = {
  report_user: 'user',
  report_chart: 'chart',
  report_resource_pack: 'resource_pack',
};

function sendErr(res, status, message, code) {
  return res.status(status).json({ error: message, code });
}

function authUser(req, res) {
  try {
    return verifyToken(req);
  } catch {
    sendErr(res, 401, 'Unauthorized', 'unauthorized');
    return null;
  }
}

function normalizeId(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseAttachments(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(v)) return [];
    return v
      .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
      .slice(0, MAX_ATTACHMENTS);
  } catch {
    return [];
  }
}

async function targetExists(targetType, targetId) {
  if (targetType === 'user') {
    const { rows } = await sql`SELECT 1 FROM Users WHERE id = ${targetId} LIMIT 1`;
    return rows.length > 0;
  }
  if (targetType === 'chart') {
    const { rows } = await sql`SELECT 1 FROM Charts WHERE id = ${targetId} LIMIT 1`;
    return rows.length > 0;
  }
  if (targetType === 'resource_pack') {
    const { rows } = await sql`SELECT 1 FROM ResourcePacks WHERE id = ${targetId} LIMIT 1`;
    return rows.length > 0;
  }
  return false;
}

// 「一年未响应」自动关闭：最后一次版主动作（无则按创建时间）距今超过一年。
// 传 id 时只处理单条（详情惰性兜底），否则批量处理（cron）。
async function closeExpiredTickets(id = null) {
  const { rowCount } = await sql`
    UPDATE Tickets
    SET status = 'auto_closed',
        closed_at = NOW(),
        closed_reason = ${AUTO_CLOSE_REASON},
        updated_at = NOW()
    WHERE status IN ('open', 'in_progress')
      AND (${id}::int IS NULL OR id = ${id})
      AND COALESCE(last_staff_action_at, created_at) < NOW() - INTERVAL '1 year'
  `;
  return rowCount || 0;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  attachTiming(req, res, 'tickets');

  // Cron 自动关闭入口（原独立函数 api/cron/tickets.js，为控制在 Hobby 12 函数上限内合并到本端点）：
  // Vercel Cron 请求会携带 `Authorization: Bearer $CRON_SECRET`（CRON_SECRET 已配置时）。
  // 未配置密钥时不执行（fail-closed），请求落入下方 action 分发并返回 404。
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization === `Bearer ${cronSecret}`) {
    try {
      const closed = await closeExpiredTickets();
      console.log(`[tickets/cron] auto-closed ${closed} ticket(s)`);
      return res.status(200).json({ closed });
    } catch (e) {
      console.error('[tickets/cron] failed:', e);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  let { action } = req.query;
  if (typeof action === 'string' && action.includes('?')) action = action.split('?')[0];

  // ---------------------------------------------------------------- create
  if (action === 'create') {
    if (req.method !== 'POST') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;

    const { type, reason, targetType, targetId, subject, content, attachments } = req.body || {};

    if (!TICKET_TYPES.includes(type)) return sendErr(res, 400, 'Invalid ticket type', 'invalid_type');

    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return sendErr(res, 400, '内容不能为空', 'invalid_request');
    if (text.length > MAX_CONTENT_LENGTH) return sendErr(res, 400, '内容过长', 'invalid_request');

    // 账号状态：与评论一致，封禁/未验证邮箱不允许发起工单
    // 注意：这两处查库原本在 try 之外，一旦抛错就是无人记录的裸 500，现纳入保护。
    let me;
    try {
      const { rows: meRows } = await sql`SELECT id, status FROM Users WHERE id = ${user.id}`;
      me = meRows[0];
    } catch (e) {
      console.error('tickets:create load reporter failed:', e);
      return sendErr(res, 500, '创建工单失败，请稍后重试', 'create_failed');
    }
    if (!me) return sendErr(res, 401, 'Unauthorized', 'unauthorized');
    if (me.status === 'banned') return sendErr(res, 403, '账号已被封禁', 'account_banned');
    if (me.status !== 'active') return sendErr(res, 403, '邮箱未验证，暂不能发起工单', 'email_unverified');

    // 频率限制：每用户每天最多 N 条（Redis 不可用时跳过）
    try {
      const rateKey = redis.key(`ticket:rate:${user.id}`);
      const n = await redis.incr(rateKey);
      if (n === 1) await redis.expire(rateKey, 24 * 3600);
      if (n > DAILY_CREATE_LIMIT) return sendErr(res, 429, '提交过于频繁，请稍后再试', 'rate_limited');
    } catch (e) {
      console.warn('ticket rate limit check failed:', e && e.message ? e.message : e);
    }

    let finalTargetType = null;
    let finalTargetId = null;
    let finalSubject = typeof subject === 'string' ? subject.trim().slice(0, 200) : '';
    const finalReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 50) : null;

    if (REPORT_TYPES.includes(type)) {
      finalTargetType = targetType || TARGET_TYPE_BY_REPORT[type];
      if (finalTargetType !== TARGET_TYPE_BY_REPORT[type]) {
        return sendErr(res, 400, '举报对象类型不匹配', 'invalid_target');
      }
      finalTargetId = normalizeId(targetId);
      if (!finalTargetId) return sendErr(res, 400, 'targetId is required', 'invalid_target');
      if (finalTargetType === 'user' && finalTargetId === user.id) {
        return sendErr(res, 400, '不能举报自己', 'invalid_target');
      }
      let exists = false;
      try {
        exists = await targetExists(finalTargetType, finalTargetId);
      } catch (e) {
        console.error('tickets:create target check failed:', e);
        return sendErr(res, 500, '创建工单失败，请稍后重试', 'create_failed');
      }
      if (!exists) return sendErr(res, 404, '举报对象不存在', 'target_not_found');

      if (!finalSubject) {
        const label = finalTargetType === 'user' ? '用户' : finalTargetType === 'chart' ? '谱面' : '资源包';
        finalSubject = `举报${label} #${finalTargetId}`;
      }
    } else if (finalSubject.length < 2) {
      return sendErr(res, 400, '请填写标题（至少 2 个字）', 'invalid_request');
    }

    const attachmentsJson = JSON.stringify(parseAttachments(attachments));

    try {
      const { rows } = await sql`
        INSERT INTO Tickets (type, reason, reporter_id, target_type, target_id, subject, content, attachments)
        VALUES (${type}, ${finalReason}, ${user.id}, ${finalTargetType}, ${finalTargetId}, ${finalSubject}, ${text}, ${attachmentsJson})
        RETURNING id, type, status, created_at
      `;
      return res.status(201).json({ message: 'Ticket created', data: rows[0] });
    } catch (e) {
      // 23505：同一举报人对同一目标的未关闭工单已存在（部分唯一索引）
      if (e && (e.code === '23505' || String(e.message || '').includes('uidx_tickets_active_report'))) {
        return sendErr(res, 409, '你已提交过针对该对象的举报，正在处理中', 'duplicate_report');
      }
      console.error('ticket create failed:', e);
      return sendErr(res, 500, '创建工单失败，请稍后重试', 'create_failed');
    }
  }

  // ------------------------------------------------------------------ list
  if (action === 'list') {
    if (req.method !== 'GET') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;

    const staff = isModerator(user);
    const scope = String(req.query.scope || 'mine');
    if (scope === 'all' && !staff) return sendErr(res, 403, 'Forbidden', 'forbidden');

    const status = STATUSES.includes(String(req.query.status)) ? String(req.query.status) : null;
    const type = TICKET_TYPES.includes(String(req.query.type)) ? String(req.query.type) : null;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(Math.max(1, Number.parseInt(req.query.limit, 10) || 20), MAX_PAGE_SIZE);
    const offset = (page - 1) * limit;
    const onlyMine = scope !== 'all';

    try {
      const { rows } = await sql`
        SELECT t.id, t.type, t.reason, t.status, t.subject,
               t.target_type, t.target_id,
               t.reporter_id, t.handler_id,
               t.created_at, t.updated_at, t.closed_at,
               u.username AS reporter_username, u.avatar_url AS reporter_avatar_url,
               h.username AS handler_username
        FROM Tickets t
        JOIN Users u ON t.reporter_id = u.id
        LEFT JOIN Users h ON t.handler_id = h.id
        WHERE (${status}::text IS NULL OR t.status = ${status})
          AND (${type}::text IS NULL OR t.type = ${type})
          AND (${onlyMine}::boolean = FALSE OR t.reporter_id = ${user.id})
        ORDER BY t.updated_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;
      const { rows: countRows } = await sql`
        SELECT COUNT(*)::int AS total FROM Tickets t
        WHERE (${status}::text IS NULL OR t.status = ${status})
          AND (${type}::text IS NULL OR t.type = ${type})
          AND (${onlyMine}::boolean = FALSE OR t.reporter_id = ${user.id})
      `;
      rewriteUrlsInObject(rows);
      return res.status(200).json({ data: rows, page, limit, total: countRows[0]?.total ?? 0 });
    } catch (e) {
      console.error('ticket list failed:', e);
      return sendErr(res, 500, '加载工单失败，请稍后重试', 'list_failed');
    }
  }

  // ---------------------------------------------------------------- detail
  if (action === 'detail') {
    if (req.method !== 'GET') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;

    const id = normalizeId(req.query.id);
    if (!id) return sendErr(res, 400, 'id is required', 'invalid_request');

    try {
      // 惰性兜底：单条超期未响应的工单在查看时自动关闭
      await closeExpiredTickets(id);

      const { rows } = await sql`
        SELECT t.*, u.username AS reporter_username, u.avatar_url AS reporter_avatar_url,
               h.username AS handler_username
        FROM Tickets t
        JOIN Users u ON t.reporter_id = u.id
        LEFT JOIN Users h ON t.handler_id = h.id
        WHERE t.id = ${id}
      `;
      const ticket = rows[0];
      if (!ticket) return sendErr(res, 404, 'Not found', 'not_found');

      const staff = isModerator(user);
      if (!staff && ticket.reporter_id !== user.id) return sendErr(res, 403, 'Forbidden', 'forbidden');

      const { rows: messages } = await sql`
        SELECT m.id, m.author_id, m.content, m.attachments, m.is_internal, m.created_at,
               u.username AS author_username, u.avatar_url AS author_avatar_url, u.role AS author_role
        FROM TicketMessages m
        JOIN Users u ON m.author_id = u.id
        WHERE m.ticket_id = ${id} AND m.deleted = FALSE
          AND (${staff}::boolean = TRUE OR m.is_internal = FALSE)
        ORDER BY m.created_at ASC
        LIMIT 200
      `;

      ticket.attachments = parseAttachments(ticket.attachments);
      rewriteUrlsInObject(ticket);
      for (const m of messages) m.attachments = parseAttachments(m.attachments);
      rewriteUrlsInObject(messages);

      return res.status(200).json({ data: { ticket, messages, can_manage: staff } });
    } catch (e) {
      console.error('ticket detail failed:', e);
      return sendErr(res, 500, '加载工单失败，请稍后重试', 'detail_failed');
    }
  }

  // ----------------------------------------------------------------- reply
  if (action === 'reply') {
    if (req.method !== 'POST') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;

    const body = req.body || {};
    const id = normalizeId(body.id);
    if (!id) return sendErr(res, 400, 'id is required', 'invalid_request');

    const text = typeof body.content === 'string' ? body.content.trim() : '';
    if (!text) return sendErr(res, 400, '内容不能为空', 'invalid_request');
    if (text.length > MAX_CONTENT_LENGTH) return sendErr(res, 400, '内容过长', 'invalid_request');

    try {
      const { rows } = await sql`SELECT id, reporter_id, status FROM Tickets WHERE id = ${id}`;
      const ticket = rows[0];
      if (!ticket) return sendErr(res, 404, 'Not found', 'not_found');

      const staff = isModerator(user);
      if (!staff && ticket.reporter_id !== user.id) return sendErr(res, 403, 'Forbidden', 'forbidden');
      if (TERMINAL_STATUSES.includes(ticket.status)) {
        return sendErr(res, 409, '工单已结束，无法继续回复', 'ticket_closed');
      }

      const isInternal = staff && body.internal === true;
      const attachmentsJson = JSON.stringify(parseAttachments(body.attachments));

      await sql`
        INSERT INTO TicketMessages (ticket_id, author_id, content, attachments, is_internal)
        VALUES (${id}, ${user.id}, ${text}, ${attachmentsJson}, ${isInternal})
      `;

      if (staff) {
        // 版主回复即视为响应：推进状态并按需认领
        await sql`
          UPDATE Tickets
          SET last_staff_action_at = NOW(),
              status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
              handler_id = COALESCE(handler_id, ${user.id}),
              updated_at = NOW()
          WHERE id = ${id}
        `;
      } else {
        await sql`UPDATE Tickets SET updated_at = NOW() WHERE id = ${id}`;
      }

      return res.status(201).json({ message: 'Reply added' });
    } catch (e) {
      console.error('ticket reply failed:', e);
      return sendErr(res, 500, '回复失败，请稍后重试', 'reply_failed');
    }
  }

  // ----------------------------------------------------------------- claim
  if (action === 'claim') {
    if (req.method !== 'POST') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;
    if (!isModerator(user)) return sendErr(res, 403, 'Forbidden', 'forbidden');

    const id = normalizeId((req.body || {}).id || req.query.id);
    if (!id) return sendErr(res, 400, 'id is required', 'invalid_request');

    try {
      const { rows } = await sql`
        UPDATE Tickets
        SET handler_id = ${user.id},
            status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
            last_staff_action_at = NOW(),
            updated_at = NOW()
        WHERE id = ${id} AND status IN ('open', 'in_progress')
        RETURNING id, status, handler_id
      `;
      if (rows.length === 0) {
        const { rows: exists } = await sql`SELECT id FROM Tickets WHERE id = ${id}`;
        if (exists.length === 0) return sendErr(res, 404, 'Not found', 'not_found');
        return sendErr(res, 409, '工单已结束，无法认领', 'ticket_closed');
      }
      return res.status(200).json({ message: 'Claimed', data: rows[0] });
    } catch (e) {
      console.error('ticket claim failed:', e);
      return sendErr(res, 500, '操作失败，请稍后重试', 'claim_failed');
    }
  }

  // -------------------------------------------------- resolve / reject
  if (action === 'resolve' || action === 'reject') {
    if (req.method !== 'POST') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;
    if (!isModerator(user)) return sendErr(res, 403, 'Forbidden', 'forbidden');

    const body = req.body || {};
    const id = normalizeId(body.id || req.query.id);
    if (!id) return sendErr(res, 400, 'id is required', 'invalid_request');

    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 500) : null;
    const newStatus = action === 'resolve' ? 'resolved' : 'rejected';

    try {
      const { rows } = await sql`
        UPDATE Tickets
        SET status = ${newStatus},
            resolved_by = ${user.id},
            resolved_at = NOW(),
            closed_at = NOW(),
            closed_reason = ${note},
            last_staff_action_at = NOW(),
            updated_at = NOW()
        WHERE id = ${id} AND status IN ('open', 'in_progress')
        RETURNING id, status
      `;
      if (rows.length === 0) {
        const { rows: exists } = await sql`SELECT id FROM Tickets WHERE id = ${id}`;
        if (exists.length === 0) return sendErr(res, 404, 'Not found', 'not_found');
        return sendErr(res, 409, '工单已结束', 'ticket_closed');
      }
      return res.status(200).json({ message: `Ticket ${newStatus}`, data: rows[0] });
    } catch (e) {
      console.error('ticket resolve/reject failed:', e);
      return sendErr(res, 500, '操作失败，请稍后重试', 'update_failed');
    }
  }

  // ----------------------------------------------------------------- stats
  if (action === 'stats') {
    if (req.method !== 'GET') return res.status(405).end();
    const user = authUser(req, res);
    if (!user) return;
    if (!isModerator(user)) return sendErr(res, 403, 'Forbidden', 'forbidden');

    try {
      const { rows } = await sql`SELECT status, COUNT(*)::int AS count FROM Tickets GROUP BY status`;
      const counts = { open: 0, in_progress: 0, resolved: 0, rejected: 0, auto_closed: 0 };
      for (const r of rows) {
        if (r.status in counts) counts[r.status] = r.count;
      }
      return res.status(200).json({ data: counts });
    } catch (e) {
      console.error('ticket stats failed:', e);
      return sendErr(res, 500, '加载统计失败，请稍后重试', 'stats_failed');
    }
  }

  return res.status(404).json({ error: 'Invalid action', code: 'invalid_action' });
}
