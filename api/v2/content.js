import logger from '../_utils/logger.js';
/* eslint-env node */
import { sql } from '@vercel/postgres';
import redis from '../_utils/redis.js';
import { verifyToken, isAdmin } from '../_utils/auth.js';
import { rewriteUrlsInObject } from '../_utils/r2.js';

// /api/v2/content?type=announcements|team|creations|downloads
import { attachTiming } from '../_utils/timing.js';
import { applyCors } from '../_utils/http.js';
import { serverError } from '../_utils/respond.js';

// In-memory inflight map to prevent stampedes for heavy endpoints (module-scope)
const inflightAnnouncements = new Map();


function hasAnnouncementRows(value) {
  return Array.isArray(value) && value.length > 0;
}

function isMissingColumnError(err) {
  return err?.code === '42703' || /column .* does not exist/i.test(err?.message || '');
}

function normalizeAnnouncementRows(rows) {
  return (rows || []).map((row) => ({
    ...row,
    cover_url: row?.cover_url ?? null,
    tag_color: row?.tag_color ?? null,
    show_cover: row?.show_cover ?? false,
  }));
}

async function selectAnnouncementList({ includeContent = false, includeOptionalColumns = true } = {}) {
  let rows;

  if (includeContent) {
    ({ rows } = includeOptionalColumns
      ? await sql`
          SELECT id, title, content, slug, created_at, tag, cover_url, tag_color, show_cover
          FROM Announcements
          ORDER BY created_at DESC
        `
      : await sql`
          SELECT id, title, content, slug, created_at, tag, cover_url
          FROM Announcements
          ORDER BY created_at DESC
        `);
  } else {
    ({ rows } = includeOptionalColumns
      ? await sql`
          SELECT id, title, slug, created_at, tag, cover_url, tag_color, show_cover, LEFT(content, 200) as excerpt
          FROM Announcements
          ORDER BY created_at DESC
        `
      : await sql`
          SELECT id, title, slug, created_at, tag, cover_url, LEFT(content, 200) as excerpt
          FROM Announcements
          ORDER BY created_at DESC
        `);
  }

  return normalizeAnnouncementRows(rows);
}

async function getAnnouncementList(options = {}) {
  try {
    return await selectAnnouncementList(options);
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    logger.warn('content: Announcements optional columns are missing; using compatibility projection', err.message);
    return selectAnnouncementList({ ...options, includeOptionalColumns: false });
  }
}

async function invalidateAnnouncementsCache() {
  try {
    const cache = (await import('../_utils/cache.js')).default;
    const localCache = (await import('../_utils/localCache.js')).default;
    await cache.del(redis.key('announcements:list'));
    try { localCache.del(redis.key('announcements:list')); } catch { /* cache cleanup is best-effort */ }
  } catch (e) {
    console.warn('Cache del failed for announcements:list', e && e.message ? e.message : e);
  }
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  attachTiming(req, res, 'content');
  let { type, id, slug, author, admin: adminList, includeContent } = req.query || {};
  if (typeof type === 'string' && type.includes('?')) type = type.split('?')[0];

  const isProd = typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production';

  // Helper: safe json response with optional dev error in non-prod
  const withDevError = (status, err) => {
    if (!isProd) return res.status(status).json({ error: (err && (err.message || String(err))) || 'Error' });
    return res.status(status).json({ error: 'Internal Server Error' });
  };

  try {
    // --- Announcements --------------------------------------------------------------
    if (type === 'announcements') {
      if (req.method === 'GET') {
        const wantsAdminList = adminList === '1' || adminList === 'true' || includeContent === '1' || includeContent === 'true';

        if (id) {
          const { rows } = await sql`SELECT * FROM Announcements WHERE id = ${id}`;
          if (!rows || rows.length === 0) return res.status(404).json({ error: 'Not found' });
          const [announcement] = normalizeAnnouncementRows(rows);
          rewriteUrlsInObject(announcement);
          return res.status(200).json({ data: announcement });
        }

        if (slug) {
          const { rows } = await sql`SELECT * FROM Announcements WHERE slug = ${slug}`;
          if (!rows || rows.length === 0) return res.status(404).json({ error: 'Not found' });
          const [announcement] = normalizeAnnouncementRows(rows);
          rewriteUrlsInObject(announcement);
          return res.status(200).json({ data: announcement });
        }

        if (wantsAdminList) {
          try {
            const user = verifyToken(req);
            if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
          } catch {
            return res.status(401).json({ error: 'Unauthorized' });
          }

          const rows = await getAnnouncementList({ includeContent: true });
          rows.forEach(rewriteUrlsInObject);
          return res.status(200).json({ data: rows });
        }

        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        const cacheKey = redis.key('announcements:list');

        // Phase timing: prefer fast local in-memory cache, fallback to redis
        try {
          const localStart = Date.now();
          const localHit = localCache.get(cacheKey);
          const localMs = Date.now() - localStart;
          if (hasAnnouncementRows(localHit)) {
            logger.info(`[timing:phase] content local_cache_get ${cacheKey} ${localMs}ms hit`);
            localHit.forEach(rewriteUrlsInObject);
            return res.status(200).json({ data: localHit });
          }
          if (Array.isArray(localHit) && localHit.length === 0) {
            localCache.del(cacheKey);
            logger.warn('content: ignoring empty local announcements cache and refreshing from DB');
          }
          logger.info(`[timing:phase] content local_cache_get ${cacheKey} ${localMs}ms miss`);

          // Use inflight promise to avoid stampede
          let cached = null;
          const existing = inflightAnnouncements.get(cacheKey);
          if (existing) {
            try {
              cached = await existing;
            } catch {
              cached = null;
            }
          } else {
            const p = (async () => {
              const cacheGetStart = Date.now();
              const c = await cache.get(cacheKey);
              const cacheGetMs = Date.now() - cacheGetStart;
              logger.info(`[timing:phase] content cache_get ${cacheKey} ${cacheGetMs}ms ${c ? 'hit' : 'miss'}`);

              // If Redis is slow but we have a stale local value, return stale and kick background refresh
              const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
              if (cacheGetMs > STALE_THRESHOLD_MS) {
                const stale = localCache.get(cacheKey, true);
                if (hasAnnouncementRows(stale)) {
                  (async () => {
                    try {
                      const freshRows = await getAnnouncementList();
                      freshRows.forEach(rewriteUrlsInObject);
                      if (hasAnnouncementRows(freshRows)) {
                        await cache.set(cacheKey, freshRows, 600);
                        try { localCache.set(cacheKey, freshRows, 30); } catch { /* ignore local cache errors */ }
                      } else {
                        await cache.del(cacheKey);
                        try { localCache.del(cacheKey); } catch { /* ignore local cache errors */ }
                      }
                      logger.info('content: background refreshed announcements cache');
                    } catch (err) {
                      console.warn('content: background refresh failed', err && err.message ? err.message : err);
                    }
                  })();
                  return stale;
                }
              }

              return c;
            })();
            inflightAnnouncements.set(cacheKey, p);
            try {
              cached = await p;
            } finally {
              inflightAnnouncements.delete(cacheKey);
            }
          }

          if (hasAnnouncementRows(cached)) {
            cached.forEach(rewriteUrlsInObject);
            // warm local cache for faster subsequent requests
            try { localCache.set(cacheKey, cached, 30); } catch { /* ignore local cache errors */ }
            return res.status(200).json({ data: cached });
          }
          if (Array.isArray(cached) && cached.length === 0) {
            await cache.del(cacheKey);
            try { localCache.del(cacheKey); } catch { /* ignore local cache errors */ }
            logger.warn('content: ignoring empty remote announcements cache and refreshing from DB');
          }

          // Cache miss — run DB query and populate caches
          const dbStart = Date.now();
          const rows = await getAnnouncementList();
          const dbMs = Date.now() - dbStart;
          rows.forEach(rewriteUrlsInObject);

          try {
            if (hasAnnouncementRows(rows)) {
              await cache.set(cacheKey, rows, 600);
              try { localCache.set(cacheKey, rows, 30); } catch { /* ignore local cache errors */ }
            } else {
              await cache.del(cacheKey);
              try { localCache.del(cacheKey); } catch { /* ignore local cache errors */ }
            }
          } catch (e) {
            console.warn('Cache set failed for announcements:list', e && e.message ? e.message : e);
          }

          logger.info(`[timing:phase] content db_query announcements ${dbMs}ms`);
          return res.status(200).json({ data: rows || [] });
        } catch (e) {
          console.warn('content: announcements timing instrumentation error', e && e.message ? e.message : e);
          // Fallback to original behavior in case of error
          const cache = (await import('../_utils/cache.js')).default;
          const cacheKey = redis.key('announcements:list');
          const rows = await cache.fetchOrSet(cacheKey, async () => {
            const rows = await getAnnouncementList();
            rows.forEach(rewriteUrlsInObject);
            return rows || [];
          }, 600);
          return res.status(200).json({ data: rows });
        }
      }

      if (req.method === 'POST') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        const { title, content: bodyContent, tag, slug: newSlug, cover_url, tag_color, show_cover } = req.body || {};
        await sql`
          INSERT INTO Announcements (title, content, tag, slug, cover_url, tag_color, show_cover)
          VALUES (${title}, ${bodyContent}, ${tag}, ${newSlug || null}, ${cover_url || null}, ${tag_color || null}, ${!!show_cover})
        `;
        await invalidateAnnouncementsCache();
        return res.status(201).json({ message: 'Announcement created' });
      }

      if (req.method === 'PUT') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        const { id: editId, title: newTitle, content: bodyContent, tag: newTag, slug: newSlug, cover_url, tag_color, show_cover } = req.body || {};
        if (!editId) return res.status(400).json({ error: 'id required for update' });
        await sql`
          UPDATE Announcements
          SET title = ${newTitle}, content = ${bodyContent}, tag = ${newTag}, slug = ${newSlug || null}, cover_url = ${cover_url || null}, tag_color = ${tag_color || null}, show_cover = ${!!show_cover}
          WHERE id = ${editId}
        `;
        await invalidateAnnouncementsCache();
        return res.status(200).json({ message: 'Announcement updated' });
      }

      if (req.method === 'DELETE') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        if (!id) return res.status(400).json({ error: 'id required' });
        await sql`DELETE FROM Announcements WHERE id = ${id}`;
        await invalidateAnnouncementsCache();
        return res.status(200).json({ message: 'Deleted' });
      }
    }

    // --- Team (group results for frontend) ----------------------------------------
    if (type === 'team') {
      if (req.method === 'GET') {
        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        const cacheKey = redis.key('team:list');

        try {
          const localStart = Date.now();
          const localHit = localCache.get(cacheKey);
          const localMs = Date.now() - localStart;
          if (localHit) {
            logger.info(`[timing:phase] content local_cache_get ${cacheKey} ${localMs}ms hit`);
            return res.status(200).json({ data: localHit });
          }
          logger.info(`[timing:phase] content local_cache_get ${cacheKey} ${localMs}ms miss`);
        } catch (e) { console.warn('content: local cache check failed', e && e.message ? e.message : e); }

        const cacheGetStart = Date.now();
        const cached = await cache.get(cacheKey);
        const cacheGetMs = Date.now() - cacheGetStart;
        logger.info(`[timing:phase] content cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

        if (cacheGetMs > (process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200)) {
          const stale = localCache.get(cacheKey, true);
          if (stale) {
            (async () => {
              try {
                const { rows } = await sql`SELECT tm.*, u.role AS user_role, u.avatar_url AS user_avatar_url FROM TeamMembers tm LEFT JOIN Users u ON u.id = tm.user_id ORDER BY tm.id ASC`;
                const groups = new Map();
                for (const r of rows || []) {
                  const title = r.group_name || 'Ungrouped';
                  if (!groups.has(title)) groups.set(title, []);
                  groups.get(title).push(r);
                }
                const grouped = Array.from(groups.entries()).map(([title, members]) => ({ title, members }));
                for (const grp of grouped) grp.members.forEach(rewriteUrlsInObject);
                await cache.set(cacheKey, grouped, 600);
                try { localCache.set(cacheKey, grouped, 30); } catch { /* best-effort: ignore */ }
                logger.info('content: background refreshed team cache', cacheKey);
              } catch { /* ignore */ }
            })();

            logger.log('content: serving stale local team due to slow redis', cacheKey);
            return res.status(200).json({ data: stale });
          }
        }

        if (cached) {
          try { localCache.set(cacheKey, cached, 30); } catch { /* ignore local cache errors */ }
          return res.status(200).json({ data: cached });
        }

        const grouped = await cache.fetchOrSet(cacheKey, async () => {
          // Join Users to get the user's role (for showing permission-based avatar frames) and avatar if available
          const { rows } = await sql`SELECT tm.*, u.role AS user_role, u.avatar_url AS user_avatar_url FROM TeamMembers tm LEFT JOIN Users u ON u.id = tm.user_id ORDER BY tm.id ASC`;
          const groups = new Map();
          for (const r of rows || []) {
            const title = r.group_name || 'Ungrouped';
            if (!groups.has(title)) groups.set(title, []);
            groups.get(title).push(r);
          }

          const grouped = Array.from(groups.entries()).map(([title, members]) => ({ title, members }));
          // Rewrite member urls
          for (const grp of grouped) grp.members.forEach(rewriteUrlsInObject);
          return grouped;
        }, 600);

        try { localCache.set(cacheKey, grouped, 30); } catch { /* best-effort: ignore */ }
        return res.status(200).json({ data: grouped });
      }

      // Mutations require admin
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        if (req.method === 'POST') {
          const { name, role, user_id, bio, group_name } = req.body || {};
          await sql`
            INSERT INTO TeamMembers (name, role, user_id, bio, group_name)
            VALUES (${name}, ${role}, ${user_id || null}, ${bio || null}, ${group_name || null})
          `;
          try {
            const cache = (await import('../_utils/cache.js')).default;
            const localCache = (await import('../_utils/localCache.js')).default;
            await cache.del(redis.key('team:list'));
            try { localCache.delPrefix('team:'); } catch { /* best-effort: ignore */ }
          } catch (e) {
            console.warn('Cache del failed for team:list', e && e.message ? e.message : e);
          }
          return res.status(201).json({ message: 'Team member added' });
        }

        if (req.method === 'PUT') {
          const { id: memberId, name, role, user_id, bio, group_name } = req.body || {};
          if (!memberId) return res.status(400).json({ error: 'id required' });
          await sql`
            UPDATE TeamMembers
            SET name = ${name}, role = ${role}, user_id = ${user_id || null}, bio = ${bio || null}, group_name = ${group_name || null}
            WHERE id = ${memberId}
          `;
          try {
            const cache = (await import('../_utils/cache.js')).default;
            const localCache = (await import('../_utils/localCache.js')).default;
            await cache.del(redis.key('team:list'));
            try { localCache.delPrefix('team:'); } catch { /* best-effort: ignore */ }
          } catch (e) {
            console.warn('Cache del failed for team:list', e && e.message ? e.message : e);
          }
          return res.status(200).json({ message: 'Team member updated' });
        }

        if (req.method === 'DELETE') {
          if (!id) return res.status(400).json({ error: 'id required' });
          await sql`DELETE FROM TeamMembers WHERE id = ${id}`;
          try {
            const cache = (await import('../_utils/cache.js')).default;
            const localCache = (await import('../_utils/localCache.js')).default;
            await cache.del(redis.key('team:list'));
            try { localCache.delPrefix('team:'); } catch { /* best-effort: ignore */ }
          } catch (e) {
            console.warn('Cache del failed for team:list', e && e.message ? e.message : e);
          }
          return res.status(200).json({ message: 'Team member deleted' });
        }
      }
    }


    // --- Comments (merged here as a top-level type) -------------------------------------------------
    if (type === 'comments') {
      // GET comments for a target (e.g., target=creation&targetId=123)
      if (req.method === 'GET') {
        // 某用户发表的全部评论（个人主页「评论」页签用，公开只读）
        // 注意：必须在 target 校验之前分流，否则不带 target 的请求会 400
        if (req.query.user_id) {
          const listUserId = parseInt(req.query.user_id, 10)
          if (!listUserId || isNaN(listUserId)) return res.status(400).json({ error: 'user_id invalid' })
          const upage = parseInt(req.query.page, 10) || 1
          const ulimit = Math.min(parseInt(req.query.limit, 10) || 20, 100)
          const uoffset = (upage - 1) * ulimit
          try {
            const { rows } = await sql`
              SELECT c.id, c.content, c.created_at, c.edited_at, c.target_type, c.target_id,
                CASE c.target_type
                  WHEN 'chart' THEN (SELECT title FROM Charts WHERE id = c.target_id)
                  WHEN 'creation' THEN (SELECT title FROM Creations WHERE id = c.target_id)
                END AS target_title
              FROM Comments c
              WHERE c.user_id = ${listUserId} AND c.deleted = FALSE
              ORDER BY c.created_at DESC
              LIMIT ${ulimit} OFFSET ${uoffset}
            `
            const { rows: uTotalRows } = await sql`SELECT COUNT(*) as count FROM Comments WHERE user_id = ${listUserId} AND deleted = FALSE`
            return res.status(200).json({ data: rows, page: upage, limit: ulimit, total: parseInt(uTotalRows[0]?.count || 0, 10) })
          } catch (e) {
            console.error('content:comments:user-list error', e)
            return res.status(500).json({ error: 'Internal Server Error' })
          }
        }

        const target = req.query.target
        const targetId = parseInt(req.query.targetId, 10)
        if (!target || !targetId) return res.status(400).json({ error: 'target and targetId required' })
        const page = parseInt(req.query.page, 10) || 1
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200)
        const offset = (page - 1) * limit
        try {
          const { rows } = await sql`
            SELECT c.id, c.content, c.created_at, c.edited_at, c.user_id, u.username, u.avatar_url
            FROM Comments c
            JOIN Users u ON u.id = c.user_id
            WHERE c.target_type = ${target} AND c.target_id = ${targetId} AND c.deleted = FALSE
            ORDER BY c.created_at ASC
            LIMIT ${limit} OFFSET ${offset}
          `
          const { rows: totalRows } = await sql`SELECT COUNT(*) as count FROM Comments WHERE target_type = ${target} AND target_id = ${targetId} AND deleted = FALSE`
          const total = parseInt(totalRows[0]?.count || 0, 10)
          return res.status(200).json({ data: rows, page, limit, total })
        } catch {
          console.error('content:comments:get error')
          return res.status(500).json({ error: 'Internal Server Error' })
        }
      }

      // POST comment
      if (req.method === 'POST') {
        let user
        try {
          user = verifyToken(req)
        } catch {
          return res.status(401).json({ error: 'Unauthorized' })
        }

        // Re-fetch user record to ensure status/email
        const { rows: userRows } = await sql`SELECT id, status, email FROM Users WHERE id = ${user.id}`
        const fullUser = userRows && userRows[0] ? userRows[0] : null
        if (!fullUser || fullUser.status === 'banned') return res.status(403).json({ error: 'Forbidden' })
        if (!fullUser.email) return res.status(403).json({ error: 'Email must be verified' })

        const target = req.query.target
        const targetId = parseInt(req.query.targetId, 10)
        const { content: ccontent } = req.body || {}
        if (!target || !targetId) return res.status(400).json({ error: 'target and targetId required' })
        if (!ccontent || String(ccontent).trim().length === 0) return res.status(400).json({ error: 'content required' })
        try {
          await sql`INSERT INTO Comments (target_type, target_id, user_id, content) VALUES (${target}, ${targetId}, ${user.id}, ${ccontent})`
          return res.status(201).json({ message: 'Comment added' })
        } catch (e) {
          console.error('content:comments:post error', e)
          return serverError(res, e, { code: 'comment_post_failed', context: 'content:comments POST' })
        }
      }

      // PUT - Edit comment
      if (req.method === 'PUT') {
        let user
        try {
          user = verifyToken(req)
        } catch {
          return res.status(401).json({ error: 'Unauthorized' })
        }

        const { id: commentId, content: newContent } = req.body || {}
        if (!commentId || !newContent || String(newContent).trim().length === 0) return res.status(400).json({ error: 'id and content required' })

        try {
          const { rows } = await sql`SELECT user_id FROM Comments WHERE id = ${commentId} AND deleted = FALSE`
          if (!rows || rows.length === 0) return res.status(404).json({ error: 'Comment not found' })
          const ownerId = rows[0].user_id

          // permission: owner or admin/moderator
          const { rows: urows } = await sql`SELECT id, role FROM Users WHERE id = ${user.id}`
          const current = urows && urows[0] ? urows[0] : null
          const isPrivileged = current && (current.role === 'admin' || current.role === 'moderator')
          if (user.id !== ownerId && !isPrivileged) return res.status(403).json({ error: 'Forbidden' })

          await sql`UPDATE Comments SET content = ${newContent}, edited_at = CURRENT_TIMESTAMP WHERE id = ${commentId}`
          return res.status(200).json({ message: 'Comment updated' })
        } catch (e) {
          console.error('content:comments:put error', e)
          return serverError(res, e, { code: 'comment_update_failed', context: 'content:comments PUT' })
        }
      }

      // DELETE - soft delete comment
      if (req.method === 'DELETE') {
        let user
        try {
          user = verifyToken(req)
        } catch {
          return res.status(401).json({ error: 'Unauthorized' })
        }

        const commentId = req.query.id ? parseInt(req.query.id, 10) : null
        if (!commentId) return res.status(400).json({ error: 'id required' })

        try {
          const { rows } = await sql`SELECT user_id FROM Comments WHERE id = ${commentId} AND deleted = FALSE`
          if (!rows || rows.length === 0) return res.status(404).json({ error: 'Comment not found' })
          const ownerId = rows[0].user_id

          const { rows: urows } = await sql`SELECT id, role FROM Users WHERE id = ${user.id}`
          const current = urows && urows[0] ? urows[0] : null
          const isPrivileged = current && (current.role === 'admin' || current.role === 'moderator')
          if (user.id !== ownerId && !isPrivileged) return res.status(403).json({ error: 'Forbidden' })

          await sql`UPDATE Comments SET deleted = TRUE WHERE id = ${commentId}`
          return res.status(200).json({ message: 'Comment deleted' })
        } catch (e) {
          console.error('content:comments:delete error', e)
          return serverError(res, e, { code: 'comment_delete_failed', context: 'content:comments DELETE' })
        }
      }

      return res.status(405).end()
    }

    // --- Creations -----------------------------------------------------------------
    if (type === 'creations') {
      if (req.method === 'GET') {
        // Detail by id
        if (id) {
          const { rows } = await sql`SELECT * FROM Creations WHERE id = ${id}`;
          if (!rows || rows.length === 0) return res.status(404).json({ error: 'Not found' });
          const obj = rows[0];
          rewriteUrlsInObject(obj);
          return res.status(200).json({ data: obj });
        }

        const cache = (await import('../_utils/cache.js')).default;
        const localCache = (await import('../_utils/localCache.js')).default;
        // 缓存键必须包含所有影响结果的维度。注意：仅 ?authorId= 时 author 为 undefined，
        // 若落到 creations:list:all，会把"按 authorId 过滤后的结果"误存为该全量键，
        // 导致不同作者的筛选请求互相串缓存（甚至把 A 的作品返回给查 B 的请求）。
        const authorIdNum = req.query.authorId ? parseInt(req.query.authorId, 10) : null;
        const cacheKey = author
          ? redis.key(`creations:list:${author}`)
          : (authorIdNum && !isNaN(authorIdNum))
            ? redis.key(`creations:list:authorId:${authorIdNum}`)
            : redis.key('creations:list:all');

        // Fast local cache
        try {
          const localStart = Date.now();
          const localHit = localCache.get(cacheKey);
          const localMs = Date.now() - localStart;
          if (localHit) {
            logger.info(`[timing:phase] content local_cache_get ${cacheKey} ${localMs}ms hit`);
            return res.status(200).json({ data: localHit });
          }
          logger.info(`[timing:phase] content local_cache_get ${cacheKey} ${localMs}ms miss`);
        } catch (e) { console.warn('content: local cache check failed', e && e.message ? e.message : e); }

        // Measure remote cache latency and stale-serve if needed
        const cacheGetStart = Date.now();
        const cached = await cache.get(cacheKey);
        const cacheGetMs = Date.now() - cacheGetStart;
        logger.info(`[timing:phase] content cache_get ${cacheKey} ${cacheGetMs}ms ${cached ? 'hit' : 'miss'}`);

        const STALE_THRESHOLD_MS = process.env.LOCAL_CACHE_STALE_THRESHOLD_MS ? parseInt(process.env.LOCAL_CACHE_STALE_THRESHOLD_MS, 10) : 200;
        if (cacheGetMs > STALE_THRESHOLD_MS) {
          const stale = localCache.get(cacheKey, true);
          if (stale) {
            // background refresh
            (async () => {
              try {
                let query;
                const authorId = req.query.authorId ? parseInt(req.query.authorId, 10) : null;
                if (authorId && !isNaN(authorId)) {
                  const { rows: urows } = await sql`SELECT username FROM Users WHERE id = ${authorId}`;
                  const uname = urows && urows[0] ? urows[0].username : null;
                  if (uname) query = sql`SELECT * FROM Creations WHERE author = ${uname} ORDER BY created_at DESC`;
                  else query = sql`SELECT * FROM Creations WHERE author = ${authorId} ORDER BY created_at DESC`;
                } else if (author) {
                  query = sql`SELECT * FROM Creations WHERE author = ${author} ORDER BY created_at DESC`;
                } else {
                  query = sql`SELECT * FROM Creations ORDER BY created_at DESC`;
                }
                const { rows } = await query;
                rows.forEach(rewriteUrlsInObject);
                await cache.set(cacheKey, rows || [], 600);
                try { localCache.set(cacheKey, rows || [], 30); } catch { /* best-effort: ignore */ }
                logger.info('content: background refreshed creations cache', cacheKey);
              } catch { /* ignore */ }
            })();

            logger.log('content: serving stale local creations due to slow redis', cacheKey);
            return res.status(200).json({ data: stale });
          }
        }

        if (cached) {
          try { localCache.set(cacheKey, cached, 30); } catch { /* ignore local cache errors */ }
          const parsed = cached;
          if (parsed && Array.isArray(parsed)) parsed.forEach(rewriteUrlsInObject);
          return res.status(200).json({ data: parsed });
        }

        const rows = await cache.fetchOrSet(cacheKey, async () => {
          let query;
          // Support author by username (string) or authorId (numeric) for compatibility
          const authorId = req.query.authorId ? parseInt(req.query.authorId, 10) : null;
          if (authorId && !isNaN(authorId)) {
            // Resolve username for authorId and query by username (backwards compatible)
            const { rows: urows } = await sql`SELECT username FROM Users WHERE id = ${authorId}`;
            const uname = urows && urows[0] ? urows[0].username : null;
            if (uname) query = sql`SELECT * FROM Creations WHERE author = ${uname} ORDER BY created_at DESC`;
            else query = sql`SELECT * FROM Creations WHERE author = ${authorId} ORDER BY created_at DESC`;
          } else if (author) {
            query = sql`SELECT * FROM Creations WHERE author = ${author} ORDER BY created_at DESC`;
          } else {
            query = sql`SELECT * FROM Creations ORDER BY created_at DESC`;
          }

          const { rows } = await query;
          rows.forEach(rewriteUrlsInObject);
          return rows || [];
        }, 600);

        try { localCache.set(cacheKey, rows || [], 30); } catch { /* best-effort: ignore */ }
        return res.status(200).json({ data: rows || [] });
      }

      if (req.method === 'POST') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        // Accept both `title` and legacy `name` from clients (some frontends send `name`)
        const {
          title: bodyTitle,
          name: bodyName,
          author: newAuthor,
          cover_url: bodyCoverUrl,
          image_url: bodyImageUrl,
          video_url,
          description
        } = req.body || {};

        const title = (bodyTitle || bodyName || '').toString().trim();
        if (!title) return res.status(400).json({ error: 'title is required' });

        // Determine cover and image URLs (use whichever provided; prefer explicit)
        const cover_url = bodyCoverUrl || bodyImageUrl || null;
        const image_url = bodyImageUrl || bodyCoverUrl || null;

        await sql`
          INSERT INTO Creations (title, author, cover_url, image_url, video_url, description)
          VALUES (${title}, ${newAuthor}, ${cover_url}, ${image_url}, ${video_url || null}, ${description || null})
        `;
        try {
          const cache = (await import('../_utils/cache.js')).default;
          const localCache = (await import('../_utils/localCache.js')).default;
          await cache.del(redis.key('creations:list:all'));
          if (newAuthor) await cache.del(redis.key(`creations:list:${newAuthor}`));
          try { localCache.delPrefix('creations:'); } catch { /* best-effort: ignore */ }
        } catch (e) {
          console.warn('Cache del failed for creations keys', e && e.message ? e.message : e);
        }
        return res.status(201).json({ message: 'Creation added' });
      }

      if (req.method === 'PUT') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        const { id: editId, title: bodyTitle, name: bodyName, author, cover_url: bodyCover, image_url: bodyImage, video_url, description, type } = req.body || {};
        if (!editId) return res.status(400).json({ error: 'id required for update' });
        const finalTitle = (bodyTitle || bodyName || '').toString().trim();
        if (!finalTitle) return res.status(400).json({ error: 'title is required' });
        const finalCover = bodyCover || bodyImage || null;
        const finalImage = bodyImage || bodyCover || null;

        await sql`
          UPDATE Creations
          SET title = ${finalTitle}, author = ${author}, cover_url = ${finalCover}, image_url = ${finalImage}, video_url = ${video_url || null}, description = ${description || null}, type = ${type || null}
          WHERE id = ${editId}
        `;

        try {
          const cache = (await import('../_utils/cache.js')).default;
          const localCache = (await import('../_utils/localCache.js')).default;
          await cache.del(redis.key('creations:list:all'));
          if (author) await cache.del(redis.key(`creations:list:${author}`));
          try { localCache.delPrefix('creations:'); } catch { /* best-effort: ignore */ }
        } catch (e) {
          console.warn('Cache del failed for creations keys', e && e.message ? e.message : e);
        }
        return res.status(200).json({ message: 'Creation updated' });
      }

      if (req.method === 'DELETE') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        if (!id) return res.status(400).json({ error: 'id required' });
        await sql`DELETE FROM Creations WHERE id = ${id}`;
        try {
          await redis.del(redis.key('creations:list:all'));
          try { (await import('../_utils/localCache.js')).default.delPrefix('creations:'); } catch { /* best-effort: ignore */ }
        } catch (e) {
          console.warn('Redis del failed for creations keys', e && e.message ? e.message : e);
        }
        return res.status(200).json({ message: 'Creation deleted' });
      }
    }

    // --- Downloads -----------------------------------------------------------------
    if (type === 'downloads') {
      if (req.method === 'GET') {
        const cacheKey = redis.key('downloads:list');
        let cached;
        try {
          cached = await redis.get(cacheKey);
        } catch (e) {
          console.warn('Redis get failed for', cacheKey, e && e.message ? e.message : e);
          cached = null;
        }
        if (cached) {
          // 缓存内容损坏时不能让 JSON.parse 把整个请求打成 500：当作未命中回源重建。
          let parsed = null;
          try {
            parsed = JSON.parse(cached);
          } catch (e) {
            console.warn('content: corrupted downloads cache, refetching from DB', e && e.message ? e.message : e);
          }
          if (Array.isArray(parsed)) {
            parsed.forEach(rewriteUrlsInObject);
            return res.status(200).json({ data: parsed });
          }
        }

        const { rows } = await sql`SELECT * FROM Downloads ORDER BY created_at DESC`;
        rows.forEach(rewriteUrlsInObject);
        try {
          await redis.set(cacheKey, JSON.stringify(rows || []), 'EX', 600);
        } catch (e) {
          console.warn('Redis set failed for', cacheKey, e && e.message ? e.message : e);
        }
        return res.status(200).json({ data: rows || [] });
      }

      if (req.method === 'POST') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch {
          return res.status(401).json({ error: 'Unauthorized' });
        }

        const { platform, version, url, description } = req.body || {};
        await sql`
          INSERT INTO Downloads (platform, version, url, description)
          VALUES (${platform}, ${version}, ${url}, ${description || null})
        `;
        try {
          try {
            await redis.del(redis.key('downloads:list'));
          } catch (e) {
            console.warn('Redis del failed for downloads:list', e && e.message ? e.message : e);
          }
        } catch (e) {
          console.warn('Redis del failed for downloads:list', e && e.message ? e.message : e);
        }
        return res.status(201).json({ message: 'Download added' });
      }

      if (req.method === 'DELETE') {
        try {
          const user = verifyToken(req);
          if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
        } catch { return res.status(401).json({ error: 'Unauthorized' }); }

        if (!id) return res.status(400).json({ error: 'id required' });
        await sql`DELETE FROM Downloads WHERE id = ${id}`;
        try {
          await redis.del(redis.key('downloads:list'));
        } catch (e) {
          console.warn('Redis del failed for downloads:list', e && e.message ? e.message : e);
        }
        return res.status(200).json({ message: 'Deleted' });
      }
    }

    // Unknown type
    return res.status(404).json({ error: 'Invalid content type', typeReceived: type });
  } catch (err) {
    console.error('content handler error:', err);
    return withDevError(500, err);
  }
}
