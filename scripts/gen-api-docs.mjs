/**
 * API 文档生成器（单一数据源）
 *
 * 背景：原先 api-documentation.json 有 178KB，其中 71KB 是 paths，
 * 但 78.8% 的响应条目是重复的 401/403/500 样板，真正的数据模型只有 8KB。
 * 更要命的是：74 个真实接口（每个 ?action= 其实是一个独立接口）
 * 被压进 21 个 OpenAPI operation 里，读者根本看不出「登录」和「注册」是两个接口。
 *
 * 方案：本文件是唯一事实来源，同时产出两份内容，保证永不漂移：
 *   1. api-documentation.json —— OpenAPI 3.1，通用错误响应抽到 components.responses 复用；
 *      每个 operation 用 x-actions 逐条描述真实 action（x- 扩展是 OpenAPI 合法字段）。
 *   2. docs/API.md —— 面向人的接口清单：一个 action 一条，含方法/鉴权/参数/示例。
 *
 * 运行：node scripts/gen-api-docs.mjs
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// 鉴权级别
// ---------------------------------------------------------------------------
const AUTH = {
  public: '公开',
  user: '需登录',
  self: '需登录（仅本人）',
  privileged: '需 reviewer / moderator',
  moderator: '需 admin / moderator',
  admin: '需 admin',
};

// ---------------------------------------------------------------------------
// 接口清单：path -> method -> action[]
// ---------------------------------------------------------------------------
const CATALOG = [
  {
    path: '/api/v2/auth',
    tag: '认证 (Auth)',
    methods: {
      post: [
        { action: 'login', summary: '账号密码登录', auth: 'public',
          params: [['login', '邮箱或用户名'], ['password', '密码']],
          ok: '{ token, refreshToken, user }',
          notes: '账号未激活时返回 403 email_unverified 并补发验证码；被封禁返回 403。' },
        { action: 'register', summary: '注册新账号', auth: 'public',
          params: [['email', '邮箱'], ['username', '用户名'], ['password', '密码']],
          ok: '{ message, user }',
          notes: '创建后状态为 pending，需经 verify/activate 激活。' },
        { action: 'verify', summary: '发送邮箱验证码', auth: 'public',
          params: [['email', '邮箱']], ok: '{ message }',
          notes: '同一邮箱 30 秒一次（429）。非生产环境响应会附带 code 方便本地调试。' },
        { action: 'activate', summary: '校验验证码并激活账号', auth: 'public',
          params: [['email', '邮箱'], ['code', '验证码']], ok: '{ message }',
          notes: '同一邮箱 10 分钟内最多尝试 10 次，超出返回 429。' },
        { action: 'reset-password', summary: '重置密码', auth: 'public',
          params: [['email', '邮箱'], ['code', '验证码（第二步）'], ['newPassword', '新密码（第二步）']],
          ok: '{ message }',
          notes: '两阶段：只传 email = 发送验证码；传 email+code+newPassword = 完成重置。邮箱不存在时也返回 200，避免账号枚举。' },
        { action: 'refresh', summary: '用 refreshToken 换新 token', auth: 'public',
          params: [['refreshToken', '刷新令牌（body 或 cookie）']],
          ok: '{ token, refreshToken }',
          notes: '原子消费：旧 refreshToken 用后即失效，并发重放会拿到 401。' },
        { action: 'logout', summary: '登出并撤销 refreshToken', auth: 'user',
          params: [['refreshToken', '可选']], ok: '{ message }' },
        { action: 'oauth-token', summary: 'OAuth 授权码换 token（PKCE S256）', auth: 'public',
          params: [['grant_type', 'authorization_code'], ['code', '授权码'], ['redirect_uri', '回调地址'], ['code_verifier', 'PKCE 校验串'], ['client_id', '客户端 ID']],
          ok: '{ access_token, token_type, expires_in, user }' },
        { action: 'github-callback', summary: 'GitHub OAuth 回调换 token / 绑定', auth: 'public',
          params: [['code', 'GitHub 授权码'], ['state', 'state']],
          ok: '{ token, refreshToken, user, created }',
          notes: '携带本站 JWT 时为「绑定」，未携带时为「登录/自动注册」。' },
      ],
      get: [
        { action: 'oauth-authorize', summary: 'OAuth 授权端点（PKCE S256）', auth: 'user',
          params: [['client_id', '客户端 ID'], ['redirect_uri', '回调地址'], ['response_type', 'code'], ['code_challenge', 'PKCE 挑战'], ['code_challenge_method', 'S256'], ['state', '状态串']],
          ok: '302 重定向到 redirect_uri?code=...' },
        { action: 'milkloud-login', summary: '发起 Milkloud 登录', auth: 'public',
          params: [], ok: '302 重定向到 Milkloud 授权页' },
        { action: 'milkloud-callback', summary: 'Milkloud OAuth 回调', auth: 'public',
          params: [['code', '授权码'], ['state', 'state']], ok: '{ token, refreshToken, user }' },
        { action: 'github-login', summary: '发起 GitHub 登录', auth: 'public',
          params: [], ok: '302 重定向到 GitHub 授权页',
          notes: '未配置 GITHUB_CLIENT_ID/SECRET 时返回 500 github_not_configured。' },
      ],
    },
  },
  {
    path: '/api/v2/user',
    tag: '用户 (User)',
    methods: {
      get: [
        { action: 'me', summary: '获取当前登录用户', auth: 'user', params: [], ok: '{ user }' },
        { action: 'list', summary: '用户列表（分页/搜索/排序）', auth: 'public',
          params: [['page', '页码'], ['limit', '每页条数（≤200）'], ['sort', 'created_at|username|role'], ['order', 'asc|desc'], ['q', '搜索关键字'], ['role', '角色筛选（仅管理员）'], ['status', '状态筛选（仅管理员）']],
          ok: '{ data, page, limit, total }',
          notes: '公开请求绝不返回 email/role/status，防止全站邮箱枚举。' },
        { action: 'detail', summary: '用户详情（含其谱面）', auth: 'public',
          params: [['id', '用户 ID']], ok: '{ data: { ...user, charts[] } }',
          notes: '公开视角只展示已上架谱面。' },
        { action: 'get', summary: '用户简要信息', auth: 'public',
          params: [['id', '用户 ID']], ok: '{ data }' },
        { action: 'followers', summary: '粉丝列表', auth: 'public',
          params: [['id', '用户 ID'], ['page', '页码'], ['limit', '每页条数']], ok: '{ data, page, limit, total }' },
        { action: 'following', summary: '关注列表', auth: 'public',
          params: [['id', '用户 ID'], ['page', '页码'], ['limit', '每页条数']], ok: '{ data, page, limit, total }' },
      ],
      post: [
        { action: 'update', summary: '更新资料', auth: 'self',
          params: [['username', '用户名'], ['bio', '简介'], ['avatar_url', '头像'], ['id', '目标用户 ID（仅管理员）']],
          ok: '{ message, user, usernameChange }',
          notes: '用户名每 365 天只能改一次（管理员可绕过）；github_id 只能置空，绑定必须走 GitHub 授权。' },
        { action: 'change-password', summary: '修改密码', auth: 'self',
          params: [['oldPassword', '旧密码'], ['newPassword', '新密码'], ['id', '目标用户 ID（仅管理员）']], ok: '{ message }' },
        { action: 'follow', summary: '关注 / 取关', auth: 'user',
          params: [['userId', '目标用户 ID'], ['action', 'follow|unfollow']],
          ok: '{ message, followers_count, following_count, is_following }' },
        { action: 'send-email-code', summary: '向新邮箱发送换绑验证码', auth: 'user',
          params: [['email', '新邮箱'], ['password', '当前密码（身份确认）']], ok: '{ message, email }',
          notes: '必须校验当前密码，防止会话被盗后直接改绑邮箱。' },
        { action: 'change-email', summary: '校验验证码并完成换绑', auth: 'user',
          params: [['email', '新邮箱'], ['code', '验证码']], ok: '{ message, user }' },
      ],
    },
  },
  {
    path: '/api/v2/charts',
    tag: '谱面 (Charts)',
    methods: {
      get: [
        { action: 'list', summary: '谱面列表（分页/搜索/筛选）', auth: 'public',
          params: [['page', '页码'], ['limit', '每页条数（≤200）'], ['sort', 'oldest|newest'], ['q', '搜索（标题/艺术家/谱师/上传者）'], ['uploader_id', '按上传者过滤'], ['status', 'approved|pending|all'], ['published', '1|0（0 仅特权角色）']],
          ok: '{ data: Chart[] }',
          notes: '普通用户默认只看已上架 + 自己的；hidden 谱面一律不可见。' },
        { action: 'detail', summary: '谱面详情', auth: 'public',
          params: [['id', '谱面 ID']], ok: '{ data: Chart }',
          notes: '未上架谱面仅上传者本人与特权角色可见；hidden 仅特权角色可见（对外 404）。`assets_manifest` 保留包内全部资源路径，CommunityREM 的轨道贴图、shaders.json 等也按原相对路径返回。' },
        { action: 'history', summary: '谱面流转历史（投票/上架申请/审计）', auth: 'public',
          params: [['id', '谱面 ID']], ok: '{ data: Event[] }' },
      ],
      post: [
        { action: 'like', summary: '点赞 / 取消点赞', auth: 'user',
          params: [['chartId', '谱面 ID'], ['action', 'like|unlike']], ok: '{ message, is_liked, like_count }' },
        { action: 'moderate', summary: '管理谱面状态', auth: 'privileged',
          params: [['chartId', '谱面 ID'], ['action', 'hide|reject|restore|re-review']], ok: '{ message, status }',
          notes: 're-review 会清空该谱面历史投票。' },
        { action: 'delete', summary: '软删除谱面（置为 hidden）', auth: 'self',
          params: [['id', '谱面 ID']], ok: '{ message, status }',
          notes: '仅隐藏，投票/成绩/点赞/评论等关联数据全部保留，可恢复。' },
      ],
      delete: [
        { action: 'delete', summary: '软删除谱面（同 POST action=delete）', auth: 'self',
          params: [['id', '谱面 ID']], ok: '{ message, status }' },
      ],
    },
  },
  {
    path: '/api/v2/scores',
    tag: '成绩 (Scores)',
    methods: {
      get: [
        { action: 'recent', summary: '最近成绩（分页）', auth: 'public',
          params: [['page', '页码（默认 1）'], ['limit', '每页条数（默认 50，≤100）']], ok: '{ data }' },
        { action: 'leaderboard', summary: '谱面排行榜（分页）', auth: 'public',
          params: [['chartId', '谱面 ID'], ['page', '页码（默认 1）'], ['limit', '每页条数（默认 100，≤200）']], ok: '{ data }' },
        { action: 'user', summary: '某用户的成绩列表（分页）', auth: 'public',
          params: [['user_id', '用户 ID'], ['page', '页码（默认 1）'], ['limit', '每页条数（默认 50，≤200）']], ok: '{ data }' },
      ],
      post: [
        { action: 'upload', summary: '上传成绩', auth: 'user',
          params: [['chartId', '谱面 ID'], ['score', '0–1010000'], ['acc', '准确率'], ['perfect_big', ''], ['perfect_small', ''], ['great', ''], ['good', ''], ['bad', ''], ['miss', ''], ['max_combo', '']],
          ok: '{ data, achievement }',
          notes: 'rank/reality/achievement（R/AP/FC）由服务端按分数与谱面等级计算，不接受客户端传入。' },
      ],
    },
  },
  {
    path: '/api/v2/records',
    tag: '游玩记录 (Records)',
    methods: {
      get: [
        { action: 'getsong', summary: '我的某个谱面的记录（按分数排序）', auth: 'user',
          params: [['chartId', '谱面 ID 或 chart hash'], ['page', ''], ['limit', '≤100']], ok: '{ data: { items, total } }' },
        { action: 'getall', summary: '我的全部记录（按时间排序）', auth: 'user',
          params: [['page', ''], ['limit', '≤100']], ok: '{ data: { items, total } }' },
        { action: 'download', summary: '下载记录文件', auth: 'public',
          params: [['id', '记录 ID']], ok: '二进制流或 302',
          notes: '明文记录直出；仍是密文的用本地 RSA 私钥解密后返回，并回写明文。' },
      ],
      post: [
        { action: 'upload', summary: '上传游玩记录', auth: 'user',
          params: [['chartId', '谱面 ID（query）'], ['body', '原始二进制（RSA 加密的 asar）']],
          ok: '{ data: { id } }',
          notes: '每个 (用户, 谱面) 最多保留 4 条，超出按分数从低到高清理。' },
      ],
    },
  },
  {
    path: '/api/v2/resource_packs',
    tag: '资源包 (Resource Packs)',
    methods: {
      get: [
        { action: 'list', summary: '资源包列表', auth: 'public', params: [['page', ''], ['limit', ''], ['q', '搜索']], ok: '{ data }' },
        { action: 'detail', summary: '资源包详情', auth: 'public', params: [['id', '资源包 ID']], ok: '{ data }' },
        { action: 'download', summary: '下载资源包', auth: 'public', params: [['id', '资源包 ID']], ok: '二进制流或 302' },
      ],
      post: [
        { action: 'init', summary: '初始化上传（获取直传签名）', auth: 'user', params: [['filename', ''], ['size', '']], ok: '{ data }' },
        { action: 'finalize', summary: '完成上传并登记', auth: 'user', params: [['key', '对象键'], ['meta', '资源包元信息']], ok: '{ data }' },
        { action: 'upload', summary: '上传资源包', auth: 'user', params: [['file', '文件']], ok: '{ data }' },
        { action: 'review', summary: '审核资源包', auth: 'privileged', params: [['id', ''], ['approve', 'boolean']], ok: '{ data }' },
      ],
    },
  },
  {
    path: '/api/v2/studio',
    tag: '审核台 (Studio)',
    methods: {
      get: [
        { action: 'pending', summary: '待审核谱面（含投票数）', auth: 'privileged',
          params: [['page', ''], ['limit', '≤200'], ['q', '搜索'], ['sort', 'oldest|newest']], ok: '{ data, page, limit, total }' },
        { action: 'publish-requests', summary: '待处理上架申请', auth: 'privileged', params: [], ok: '{ data }' },
        { action: 'queue', summary: '统一审核队列', auth: 'privileged',
          params: [['filter', 'pending_queue|pending|publish_requests|approved|published|rejected_review|rejected_publish'], ['page', ''], ['limit', ''], ['q', '']],
          ok: '{ data, page, limit }' },
      ],
      post: [
        { action: 'vote', summary: '谱面审核投票', auth: 'moderator',
          params: [['chartId', ''], ['vote', 'approve|reject']],
          ok: '{ message, approves, rejects, status }',
          notes: '双人通过制：approve≥2 → approved；reject≥1 → rejected。' },
        { action: 'approve-publish', summary: '上架申请投票', auth: 'moderator',
          params: [['requestId', ''], ['approve', 'boolean']], ok: '{ message, approves, rejects, processed, approved }' },
        { action: 'request-publish', summary: '申请上架自己的谱面', auth: 'self',
          params: [['chartId', '谱面 ID']], ok: '{ message }',
          notes: '仅上传者本人，且谱面状态须已 approved。' },
      ],
    },
  },
  {
    path: '/api/v2/tickets',
    tag: '工单 (Tickets)',
    methods: {
      get: [
        { action: 'list', summary: '工单列表', auth: 'user',
          params: [['scope', 'mine|all（all 需版主）'], ['status', ''], ['type', ''], ['page', ''], ['limit', '≤200']],
          ok: '{ data, page, limit, total }' },
        { action: 'detail', summary: '工单详情（含消息）', auth: 'user', params: [['id', '工单 ID']],
          ok: '{ data: { ticket, messages, can_manage } }',
          notes: '非版主只能看自己的单，且看不到 is_internal 内部备注。' },
        { action: 'stats', summary: '工单统计', auth: 'moderator', params: [], ok: '{ data: counts }' },
      ],
      post: [
        { action: 'create', summary: '创建工单 / 举报', auth: 'user',
          params: [['type', 'report_user|report_chart|report_resource_pack|general'], ['subject', '标题（general 必填）'], ['content', '正文（≤5000）'], ['targetType', ''], ['targetId', ''], ['attachments', 'URL 数组（≤10）']],
          ok: '{ message, data }',
          notes: '每用户每天 10 条；同一目标未关闭的重复举报返回 409。' },
        { action: 'reply', summary: '回复工单', auth: 'user',
          params: [['id', '工单 ID'], ['content', '正文'], ['internal', '内部备注（仅版主）'], ['attachments', '']], ok: '{ message }' },
        { action: 'claim', summary: '认领工单', auth: 'moderator', params: [['id', '工单 ID']], ok: '{ message, data }' },
        { action: 'resolve', summary: '标记已解决', auth: 'moderator', params: [['id', ''], ['note', '备注']], ok: '{ message, data }' },
        { action: 'reject', summary: '驳回工单', auth: 'moderator', params: [['id', ''], ['note', '备注']], ok: '{ message, data }' },
      ],
    },
  },
  {
    path: '/api/v2/content',
    tag: '内容 (Content)',
    methods: {
      get: [
        { action: '(type=announcements)', summary: '公告列表 / 详情', auth: 'public',
          params: [['type', 'announcements'], ['id', '按 ID 查'], ['slug', '按 slug 查'], ['admin', '1 时需管理员且返回正文']], ok: '{ data }' },
        { action: '(type=team)', summary: '团队成员（按分组）', auth: 'public', params: [['type', 'team']], ok: '{ data }' },
        { action: '(type=creations)', summary: '作品列表 / 详情', auth: 'public',
          params: [['type', 'creations'], ['id', ''], ['author', '按用户名'], ['authorId', '按用户 ID']], ok: '{ data }' },
        { action: '(type=downloads)', summary: '客户端下载列表', auth: 'public', params: [['type', 'downloads']], ok: '{ data }' },
        { action: '(type=comments)', summary: '评论列表', auth: 'public',
          params: [['type', 'comments'], ['target', 'chart|creation'], ['targetId', ''], ['user_id', '查某人的评论'], ['page', ''], ['limit', '']], ok: '{ data, page, limit, total }' },
      ],
      post: [
        { action: '(comments)', summary: '发表评论', auth: 'user', params: [['target', ''], ['targetId', ''], ['content', '']], ok: '{ message }', notes: '邮箱未验证或封禁返回 403。' },
        { action: '(announcements/team/creations/downloads)', summary: '新建内容', auth: 'admin', params: [], ok: '{ message }' },
      ],
      put: [
        { action: '(comments)', summary: '编辑评论', auth: 'self', params: [['id', ''], ['content', '']], ok: '{ message }' },
        { action: '(announcements/team/creations)', summary: '更新内容', auth: 'admin', params: [['id', '']], ok: '{ message }' },
      ],
      delete: [
        { action: '(comments)', summary: '删除评论（软删除）', auth: 'self', params: [['id', '']], ok: '{ message }' },
        { action: '(announcements/team/creations/downloads)', summary: '删除内容', auth: 'admin', params: [['id', '']], ok: '{ message }' },
      ],
    },
  },
  {
    path: '/api/v2/upload',
    tag: '上传 (Upload)',
    methods: {
      get: [
        { action: 'avatar', summary: '获取用户头像', auth: 'public', params: [['action', 'avatar'], ['userId', '用户 ID']], ok: '图片二进制或 307 重定向', notes: '默认头像直接返回 PNG；R2 头像可能重定向到 CDN。' },
      ],
      post: [
        { action: 'init', summary: '初始化谱面资源清单上传', auth: 'user',
          params: [['type', '固定为 chart-zip'], ['action', '固定为 init'], ['resources', 'JSON 数组：[{ path, size, contentType }]']],
          ok: '{ packageId, prefix, resources[{ path, key, size, contentType, inline, presignedUrl? }], expiresAt }',
          notes: '最多 200 个资源。单文件小于 3.5 MiB 且 inline 总预算足够时随 finalize 提交；否则返回 R2 presignedUrl 直传。' },
        { action: 'finalize', summary: '提交资源清单并完成谱面登记', auth: 'user',
          params: [['type', '固定为 chart-zip'], ['action', '固定为 finalize'], ['packageId', 'init 返回包 ID'], ['resources', 'init 返回并补充 inline/key 的资源数组'], ['title/artist/charter/difficulty/level/bpm/offset/description', '谱面元数据'], ['allow_ai_learning', 'boolean'], ['inline 文件', 'multipart 字段，字段名由 inlineFieldName(path) 生成']],
          ok: '{ message, id, packageId, warning? }',
          notes: '表单字段优先；缺失时使用包内元数据兜底。CommunityREM 的 meta.offset 为毫秒，入库自动转秒。' },
        { action: '(zip)', summary: '上传完整谱面 ZIP', auth: 'user',
          params: [['type', '固定为 chart-zip'], ['file', 'multipart ZIP 文件'], ['title/artist/charter/difficulty/level/bpm/offset/description', '谱面元数据'], ['allow_ai_learning', 'boolean']],
          ok: '{ message, id, packageId, warning? }',
          notes: '兼容整包上传；服务端解压后同样走 resources 清单与 R2 对象存储。' },
      ],
    },
    notes: '按 type 分发：avatar / evidence / file / chart-zip / chart。chart-zip 支持 CommunityREM 目录打成的 ZIP：主体为 chart.json，shaders.json 可选，音频/曲绘/轨道贴图按 meta 相对路径解析。拒绝绝对路径、盘符与 .. 穿越；同名资源歧义会报错。ZIP 单文件上限 64 MiB、总解压上限 200 MiB。',
  },
  {
    path: '/api/v2/convert-zip',
    tag: '工具 (Utils)',
    methods: {
      get: [
        { action: '(无)', summary: '获取谱面资源元数据（不在服务端转换或打包）', auth: 'public',
          params: [['chartId', '谱面 ID；PhiZone 可使用 pz- 前缀'], ['source', 'local|phizone，默认按 ID 判断'], ['includeChartJson', '1 时附带原始 chart JSON'], ['inlineCover', '1 时返回曲绘 data URL']],
          ok: '{ data: { chartUrl, audioUrl, coverUrl, metaUrl, extraUrl, title, isZip, chartJson?, coverData? } }',
          notes: 'CommunityREM 的音频与曲绘优先按内联 meta 解析；全部包内资源通过 /api/v2/charts?action=detail 的 assets_manifest 获取。download=1 或 format=zip 返回 403。' },
      ],
    },
  },
  {
    path: '/api/v2/admin',
    tag: '管理员 (Admin)',
    methods: {
      get: [
        { action: 'stats', summary: '站点统计', auth: 'admin', params: [], ok: '{ data }' },
        { action: 'users', summary: '用户管理列表', auth: 'admin',
          params: [['page', ''], ['limit', '≤500'], ['sort', ''], ['order', ''], ['role', ''], ['status', ''], ['q', '']], ok: '{ data, page, limit, total }' },
        { action: 'charts', summary: '谱面管理列表', auth: 'admin', params: [['status', 'pending|approved|rejected']], ok: '{ data }' },
      ],
      put: [
        { action: 'users', summary: '修改用户角色 / 状态', auth: 'admin',
          params: [['userId', ''], ['role', 'user|admin|reviewer|moderator'], ['status', 'active|suspended|banned|pending']], ok: '{ message, user }' },
        { action: 'charts', summary: '修改谱面状态', auth: 'admin',
          params: [['chartId', '或 id'], ['status', 'pending|approved|rejected']], ok: '{ message }' },
      ],
    },
  },
];

// ---------------------------------------------------------------------------
// 通用错误响应（原先在每个 operation 里重复 146 次，这里集中复用）
// ---------------------------------------------------------------------------
const COMMON_RESPONSES = {
  BadRequest: { description: '请求参数缺失或不合法', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  Unauthorized: { description: '未登录或 token 无效/过期', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  Forbidden: { description: '已登录但权限不足（或账号被封禁 / 邮箱未验证）', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  NotFound: { description: '资源不存在', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  Conflict: { description: '资源冲突（重复创建 / 状态已流转）', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  TooManyRequests: { description: '触发频率限制', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  InternalError: { description: '服务器内部错误（生产环境只回固定文案 + code，不泄露内部信息）', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
};

// ---------------------------------------------------------------------------
// 生成 OpenAPI
// ---------------------------------------------------------------------------
function buildOpenApi() {
  const paths = {};
  const tags = [];

  for (const ep of CATALOG) {
    tags.push({ name: ep.tag });
    const item = {};

    for (const [method, actions] of Object.entries(ep.methods)) {
      const namedActions = actions.filter((a) => !a.action.startsWith('(')).map((a) => a.action);
      const op = {
        tags: [ep.tag],
        operationId: `${path.basename(ep.path)}${method[0].toUpperCase()}${method.slice(1)}`,
        summary: `${ep.tag} 端点（${method.toUpperCase()}）`,
        description: [
          ep.notes || `所有操作通过 \`?action=\` 分发，共 ${actions.length} 个动作，逐条见 \`x-actions\`。`,
          '鉴权：`Authorization: Bearer <jwt>`。跨域场景必须走 Bearer，Cookie 仅同源有效。',
        ].join('\n\n'),
        parameters: [
          {
            name: 'action',
            in: 'query',
            description: '要执行的操作',
            required: !actions.some((a) => a.action.startsWith('(')),
            schema: namedActions.length ? { type: 'string', enum: namedActions } : { type: 'string' },
          },
        ],
        responses: {
          200: { description: '成功', content: { 'application/json': { schema: { type: 'object' } } } },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
          429: { $ref: '#/components/responses/TooManyRequests' },
          500: { $ref: '#/components/responses/InternalError' },
        },
        // 关键：把 74 个真实接口逐条展开描述，而不是只丢一个 action enum
        'x-actions': actions.map((a) => ({
          action: a.action,
          summary: a.summary,
          auth: a.auth,
          params: a.params.map(([name, desc]) => ({ name, description: desc || '' })),
          success: a.ok,
          notes: a.notes || null,
        })),
      };
      item[method] = op;
    }

    paths[ep.path] = item;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Milracle API',
      description:
        'Milracle 音游平台 API。\n\n' +
        '所有端点均为「单路径 + ?action= 分发」，本文件用 `x-actions` 把每个动作逐条展开；' +
        '人类可读的接口清单见 `docs/API.md`（由 scripts/gen-api-docs.mjs 从同一数据源生成）。',
      version: '2.0.0',
      contact: { name: 'Milracle Team' },
    },
    servers: [{ url: 'https://api.xhsr.org.cn', description: '生产环境（Vercel Node 24，区域 hkg1）' }],
    security: [{ bearerAuth: [] }],
    tags,
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: '登录接口返回的 JWT，有效期 7 天' },
      },
      responses: COMMON_RESPONSES,
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: { type: 'string', description: '面向用户的错误文案（生产环境为固定文案，不含内部信息）' },
            code: { type: 'string', description: '机器可读错误码，前端按此分支处理' },
          },
          required: ['error'],
        },
        User: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            username: { type: 'string' },
            email: { type: 'string', description: '仅本人或管理员可见' },
            avatar_url: { type: 'string', nullable: true },
            milkloud_id: { type: 'string', nullable: true },
            bio: { type: 'string', nullable: true },
            role: { type: 'string', enum: ['user', 'admin', 'reviewer', 'moderator'] },
            status: { type: 'string', enum: ['active', 'pending', 'banned', 'suspended'] },
            followers_count: { type: 'integer' },
            following_count: { type: 'integer' },
            is_following: { type: 'boolean' },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        ChartAsset: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'ZIP 内相对路径，CommunityREM 资源按此路径保留' },
            key: { type: 'string', description: 'R2 对象键' },
            url: { type: 'string', description: '公开资源 URL' },
            size: { type: 'integer', minimum: 0 },
            contentType: { type: 'string' },
            referenced: { type: 'boolean', description: '是否被谱面或 extra.json 引用' },
          },
          required: ['path', 'key', 'url', 'size', 'contentType'],
        },
        Chart: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            title: { type: 'string' },
            artist: { type: 'string', nullable: true },
            charter: { type: 'string', nullable: true },
            difficulty: { type: 'string', nullable: true },
            level: { type: 'string', nullable: true },
            bpm: { type: 'string', nullable: true },
            cover_url: { type: 'string', nullable: true },
            chart_url: { type: 'string', nullable: true },
            audio_url: { type: 'string', nullable: true },
            meta_url: { type: 'string', nullable: true },
            extra_url: { type: 'string', nullable: true },
            assets_manifest: { type: 'array', items: { $ref: '#/components/schemas/ChartAsset' } },
            status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'hidden'] },
            published: { type: 'boolean', nullable: true },
            allow_ai_learning: { type: 'boolean' },
            uploader_id: { type: 'integer' },
            uploader_name: { type: 'string', nullable: true },
            like_count: { type: 'integer' },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        Score: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            user_id: { type: 'integer' },
            chart_id: { type: 'integer' },
            score: { type: 'integer', minimum: 0, maximum: 1010000 },
            acc: { type: 'number' },
            rank: { type: 'string', enum: ['F', 'C', 'B', 'A', 'S', 'SS', 'M'] },
            reality: { type: 'number', description: '服务端按分数与谱面等级计算，不接受客户端传入' },
            achievement: { type: 'string', nullable: true, enum: ['R', 'AP', 'FC', null] },
            max_combo: { type: 'integer' },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        Record: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            props: { $ref: '#/components/schemas/RecordProperties' },
            file_url: { type: 'string' },
            file_hash: { type: 'string' },
            create_time: { type: 'integer', description: 'Unix 秒' },
          },
        },
        RecordProperties: {
          type: 'object',
          properties: {
            username: { type: 'string' },
            chart_hash: { type: 'string' },
            chart_env: { type: 'string' },
            game_version: { type: 'string' },
            grade: { type: 'string' },
            score: { type: 'integer' },
            score_accuracy: { type: 'number' },
            modifiers: {},
            played_at: { type: 'string' },
          },
        },
        ResourcePack: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            name: { type: 'string' },
            description: { type: 'string', nullable: true },
            version: { type: 'string', nullable: true },
            cover_url: { type: 'string', nullable: true },
            file_url: { type: 'string', nullable: true },
            status: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
            uploader_id: { type: 'integer' },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        Ticket: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            type: { type: 'string', enum: ['report_user', 'report_chart', 'report_resource_pack', 'general'] },
            status: { type: 'string', enum: ['open', 'in_progress', 'resolved', 'rejected', 'auto_closed'] },
            subject: { type: 'string' },
            content: { type: 'string' },
            target_type: { type: 'string', nullable: true },
            target_id: { type: 'integer', nullable: true },
            reporter_id: { type: 'integer' },
            handler_id: { type: 'integer', nullable: true },
            attachments: { type: 'array', items: { type: 'string' } },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 生成 Markdown
// ---------------------------------------------------------------------------
function buildMarkdown() {
  const L = [];
  let total = 0;

  L.push('# Milracle API 接口清单');
  L.push('');
  L.push('> 由 `scripts/gen-api-docs.mjs` 自动生成，请勿手改——改该文件后重新运行 `node scripts/gen-api-docs.mjs`。');
  L.push('');
  L.push('- **Base URL**：`https://api.xhsr.org.cn`（Vercel Node 24，区域 `hkg1`）');
  L.push('- **鉴权**：`Authorization: Bearer <jwt>`。API 已独立部署，跨域场景**必须**用 Bearer（Cookie 仅同源有效）。');
  L.push('- **错误约定**：所有非 2xx 返回 `{ "error": "文案", "code": "机器码" }`。生产环境 `error` 为固定文案，不泄露内部信息；前端请按 `code` 分支。');
  L.push('- **函数上限**：`maxDuration` 30 秒。');
  L.push('');
  L.push('## 鉴权级别');
  L.push('');
  L.push('| 标记 | 含义 |');
  L.push('| --- | --- |');
  for (const [k, v] of Object.entries(AUTH)) L.push(`| \`${k}\` | ${v} |`);
  L.push('');
  L.push('## 目录');
  L.push('');
  for (const ep of CATALOG) {
    const anchor = ep.tag.replace(/[^\w\u4e00-\u9fa5]+/g, '-').toLowerCase();
    const n = Object.values(ep.methods).reduce((s, a) => s + a.length, 0);
    L.push(`- [${ep.tag}](#${anchor}) —— ${n} 个接口 \`${ep.path}\``);
    total += n;
  }
  L.push('');
  L.push(`共 **${total}** 个接口，分布在 ${CATALOG.length} 个端点。`);
  L.push('');

  for (const ep of CATALOG) {
    L.push('---');
    L.push('');
    L.push(`## ${ep.tag}`);
    L.push('');
    L.push(`**\`${ep.path}\`**`);
    L.push('');
    if (ep.notes) L.push(`> ${ep.notes}`) && L.push('');

    for (const [method, actions] of Object.entries(ep.methods)) {
      for (const a of actions) {
        const authLabel = AUTH[a.auth] || a.auth;
        const qs = a.action.startsWith('(')
          ? ''
          : `?action=${a.action}`;
        L.push(`### \`${method.toUpperCase()} ${ep.path}${qs}\``);
        L.push('');
        L.push(`${a.summary}　·　**鉴权：${authLabel}**`);
        L.push('');
        if (a.params.length) {
          L.push('| 参数 | 说明 |');
          L.push('| --- | --- |');
          for (const [name, desc] of a.params) L.push(`| \`${name}\` | ${desc || '—'} |`);
          L.push('');
        }
        L.push(`**成功响应**：\`${a.ok}\``);
        L.push('');
        if (a.notes) {
          L.push(`> ${a.notes}`);
          L.push('');
        }
      }
    }
  }

  L.push('---');
  L.push('');
  L.push('## 通用错误码');
  L.push('');
  L.push('| HTTP | code 示例 | 含义 |');
  L.push('| --- | --- | --- |');
  L.push('| 400 | `invalid_request` | 参数缺失或不合法 |');
  L.push('| 401 | `unauthorized` | 未登录 / token 无效或过期 |');
  L.push('| 403 | `account_banned` / `email_unverified` / `forbidden` | 权限不足或账号状态受限 |');
  L.push('| 404 | `not_found` | 资源不存在 |');
  L.push('| 409 | `duplicate_report` / `ticket_closed` | 资源冲突 |');
  L.push('| 422 | — | 上传内容未通过校验（仅 records） |');
  L.push('| 429 | `rate_limited` | 触发频率限制 |');
  L.push('| 500 | `internal_error` | 服务端错误（生产不返回内部细节） |');
  L.push('| 502 | `github_upstream_error` | 上游（GitHub / Milkloud）异常 |');
  L.push('| 503 | — | 依赖功能未就绪（如未执行数据库迁移） |');
  L.push('');

  return L.join('\n');
}

// ---------------------------------------------------------------------------
const openapi = buildOpenApi();
const md = buildMarkdown();

fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'api-documentation.json'), `${JSON.stringify(openapi, null, 2)}\n`);
fs.writeFileSync(path.join(ROOT, 'docs', 'API.md'), md);

const actionCount = Object.values(openapi.paths)
  .flatMap((p) => Object.entries(p))
  .reduce((s, [, op]) => s + (op['x-actions']?.length || 0), 0);

console.log('api-documentation.json :', fs.statSync(path.join(ROOT, 'api-documentation.json')).size, 'B');
console.log('docs/API.md            :', fs.statSync(path.join(ROOT, 'docs', 'API.md')).size, 'B');
console.log('展开的 action 数        :', actionCount);
