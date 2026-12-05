# Milracle API 接口清单

> 由 `scripts/gen-api-docs.mjs` 自动生成，请勿手改——改该文件后重新运行 `node scripts/gen-api-docs.mjs`。

- **Base URL**：`https://api.xhsr.org.cn`（Vercel Node 24，区域 `hkg1`）
- **鉴权**：`Authorization: Bearer <jwt>`。API 已独立部署，跨域场景**必须**用 Bearer（Cookie 仅同源有效）。
- **错误约定**：所有非 2xx 返回 `{ "error": "文案", "code": "机器码" }`。生产环境 `error` 为固定文案，不泄露内部信息；前端请按 `code` 分支。
- **函数上限**：`maxDuration` 30 秒。

## 鉴权级别

| 标记 | 含义 |
| --- | --- |
| `public` | 公开 |
| `user` | 需登录 |
| `self` | 需登录（仅本人） |
| `privileged` | 需 reviewer / moderator |
| `moderator` | 需 admin / moderator |
| `admin` | 需 admin |

## 目录

- [认证 (Auth)](#认证-auth-) —— 13 个接口 `/api/v2/auth`
- [用户 (User)](#用户-user-) —— 11 个接口 `/api/v2/user`
- [谱面 (Charts)](#谱面-charts-) —— 7 个接口 `/api/v2/charts`
- [成绩 (Scores)](#成绩-scores-) —— 4 个接口 `/api/v2/scores`
- [游玩记录 (Records)](#游玩记录-records-) —— 4 个接口 `/api/v2/records`
- [资源包 (Resource Packs)](#资源包-resource-packs-) —— 7 个接口 `/api/v2/resource_packs`
- [审核台 (Studio)](#审核台-studio-) —— 6 个接口 `/api/v2/studio`
- [工单 (Tickets)](#工单-tickets-) —— 8 个接口 `/api/v2/tickets`
- [内容 (Content)](#内容-content-) —— 11 个接口 `/api/v2/content`
- [上传 (Upload)](#上传-upload-) —— 4 个接口 `/api/v2/upload`
- [工具 (Utils)](#工具-utils-) —— 1 个接口 `/api/v2/convert-zip`
- [管理员 (Admin)](#管理员-admin-) —— 5 个接口 `/api/v2/admin`

共 **81** 个接口，分布在 12 个端点。

---

## 认证 (Auth)

**`/api/v2/auth`**

### `POST /api/v2/auth?action=login`

账号密码登录　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `login` | 邮箱或用户名 |
| `password` | 密码 |

**成功响应**：`{ token, refreshToken, user }`

> 账号未激活时返回 403 email_unverified 并补发验证码；被封禁返回 403。

### `POST /api/v2/auth?action=register`

注册新账号　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `email` | 邮箱 |
| `username` | 用户名 |
| `password` | 密码 |

**成功响应**：`{ message, user }`

> 创建后状态为 pending，需经 verify/activate 激活。

### `POST /api/v2/auth?action=verify`

发送邮箱验证码　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `email` | 邮箱 |

**成功响应**：`{ message }`

> 同一邮箱 30 秒一次（429）。非生产环境响应会附带 code 方便本地调试。

### `POST /api/v2/auth?action=activate`

校验验证码并激活账号　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `email` | 邮箱 |
| `code` | 验证码 |

**成功响应**：`{ message }`

> 同一邮箱 10 分钟内最多尝试 10 次，超出返回 429。

### `POST /api/v2/auth?action=reset-password`

重置密码　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `email` | 邮箱 |
| `code` | 验证码（第二步） |
| `newPassword` | 新密码（第二步） |

**成功响应**：`{ message }`

> 两阶段：只传 email = 发送验证码；传 email+code+newPassword = 完成重置。邮箱不存在时也返回 200，避免账号枚举。

### `POST /api/v2/auth?action=refresh`

用 refreshToken 换新 token　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `refreshToken` | 刷新令牌（body 或 cookie） |

**成功响应**：`{ token, refreshToken }`

> 原子消费：旧 refreshToken 用后即失效，并发重放会拿到 401。

### `POST /api/v2/auth?action=logout`

登出并撤销 refreshToken　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `refreshToken` | 可选 |

**成功响应**：`{ message }`

### `POST /api/v2/auth?action=oauth-token`

OAuth 授权码换 token（PKCE S256）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `grant_type` | authorization_code |
| `code` | 授权码 |
| `redirect_uri` | 回调地址 |
| `code_verifier` | PKCE 校验串 |
| `client_id` | 客户端 ID |

**成功响应**：`{ access_token, token_type, expires_in, user }`

### `POST /api/v2/auth?action=github-callback`

GitHub OAuth 回调换 token / 绑定　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `code` | GitHub 授权码 |
| `state` | state |

**成功响应**：`{ token, refreshToken, user, created }`

> 携带本站 JWT 时为「绑定」，未携带时为「登录/自动注册」。

### `GET /api/v2/auth?action=oauth-authorize`

OAuth 授权端点（PKCE S256）　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `client_id` | 客户端 ID |
| `redirect_uri` | 回调地址 |
| `response_type` | code |
| `code_challenge` | PKCE 挑战 |
| `code_challenge_method` | S256 |
| `state` | 状态串 |

**成功响应**：`302 重定向到 redirect_uri?code=...`

### `GET /api/v2/auth?action=milkloud-login`

发起 Milkloud 登录　·　**鉴权：公开**

**成功响应**：`302 重定向到 Milkloud 授权页`

### `GET /api/v2/auth?action=milkloud-callback`

Milkloud OAuth 回调　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `code` | 授权码 |
| `state` | state |

**成功响应**：`{ token, refreshToken, user }`

### `GET /api/v2/auth?action=github-login`

发起 GitHub 登录　·　**鉴权：公开**

**成功响应**：`302 重定向到 GitHub 授权页`

> 未配置 GITHUB_CLIENT_ID/SECRET 时返回 500 github_not_configured。

---

## 用户 (User)

**`/api/v2/user`**

### `GET /api/v2/user?action=me`

获取当前登录用户　·　**鉴权：需登录**

**成功响应**：`{ user }`

### `GET /api/v2/user?action=list`

用户列表（分页/搜索/排序）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `page` | 页码 |
| `limit` | 每页条数（≤200） |
| `sort` | created_at|username|role |
| `order` | asc|desc |
| `q` | 搜索关键字 |
| `role` | 角色筛选（仅管理员） |
| `status` | 状态筛选（仅管理员） |

**成功响应**：`{ data, page, limit, total }`

> 公开请求绝不返回 email/role/status，防止全站邮箱枚举。

### `GET /api/v2/user?action=detail`

用户详情（含其谱面）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 用户 ID |

**成功响应**：`{ data: { ...user, charts[] } }`

> 公开视角只展示已上架谱面。

### `GET /api/v2/user?action=get`

用户简要信息　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 用户 ID |

**成功响应**：`{ data }`

### `GET /api/v2/user?action=followers`

粉丝列表　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 用户 ID |
| `page` | 页码 |
| `limit` | 每页条数 |

**成功响应**：`{ data, page, limit, total }`

### `GET /api/v2/user?action=following`

关注列表　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 用户 ID |
| `page` | 页码 |
| `limit` | 每页条数 |

**成功响应**：`{ data, page, limit, total }`

### `POST /api/v2/user?action=update`

更新资料　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `username` | 用户名 |
| `bio` | 简介 |
| `avatar_url` | 头像 |
| `id` | 目标用户 ID（仅管理员） |

**成功响应**：`{ message, user, usernameChange }`

> 用户名每 365 天只能改一次（管理员可绕过）；github_id 只能置空，绑定必须走 GitHub 授权。

### `POST /api/v2/user?action=change-password`

修改密码　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `oldPassword` | 旧密码 |
| `newPassword` | 新密码 |
| `id` | 目标用户 ID（仅管理员） |

**成功响应**：`{ message }`

### `POST /api/v2/user?action=follow`

关注 / 取关　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `userId` | 目标用户 ID |
| `action` | follow|unfollow |

**成功响应**：`{ message, followers_count, following_count, is_following }`

### `POST /api/v2/user?action=send-email-code`

向新邮箱发送换绑验证码　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `email` | 新邮箱 |
| `password` | 当前密码（身份确认） |

**成功响应**：`{ message, email }`

> 必须校验当前密码，防止会话被盗后直接改绑邮箱。

### `POST /api/v2/user?action=change-email`

校验验证码并完成换绑　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `email` | 新邮箱 |
| `code` | 验证码 |

**成功响应**：`{ message, user }`

---

## 谱面 (Charts)

**`/api/v2/charts`**

### `GET /api/v2/charts?action=list`

谱面列表（分页/搜索/筛选）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `page` | 页码 |
| `limit` | 每页条数（≤200） |
| `sort` | oldest|newest |
| `q` | 搜索（标题/艺术家/谱师/上传者） |
| `uploader_id` | 按上传者过滤 |
| `status` | approved|pending|all |
| `published` | 1|0（0 仅特权角色） |

**成功响应**：`{ data: Chart[] }`

> 普通用户默认只看已上架 + 自己的；hidden 谱面一律不可见。

### `GET /api/v2/charts?action=detail`

谱面详情　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 谱面 ID |

**成功响应**：`{ data: Chart }`

> 未上架谱面仅上传者本人与特权角色可见；hidden 仅特权角色可见（对外 404）。`assets_manifest` 保留包内全部资源路径，CommunityREM 的轨道贴图、shaders.json 等也按原相对路径返回。

### `GET /api/v2/charts?action=history`

谱面流转历史（投票/上架申请/审计）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 谱面 ID |

**成功响应**：`{ data: Event[] }`

### `POST /api/v2/charts?action=like`

点赞 / 取消点赞　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID |
| `action` | like|unlike |

**成功响应**：`{ message, is_liked, like_count }`

### `POST /api/v2/charts?action=moderate`

管理谱面状态　·　**鉴权：需 reviewer / moderator**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID |
| `action` | hide|reject|restore|re-review |

**成功响应**：`{ message, status }`

> re-review 会清空该谱面历史投票。

### `POST /api/v2/charts?action=delete`

软删除谱面（置为 hidden）　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `id` | 谱面 ID |

**成功响应**：`{ message, status }`

> 仅隐藏，投票/成绩/点赞/评论等关联数据全部保留，可恢复。

### `DELETE /api/v2/charts?action=delete`

软删除谱面（同 POST action=delete）　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `id` | 谱面 ID |

**成功响应**：`{ message, status }`

---

## 成绩 (Scores)

**`/api/v2/scores`**

### `GET /api/v2/scores?action=recent`

最近成绩（分页）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `page` | 页码（默认 1） |
| `limit` | 每页条数（默认 50，≤100） |

**成功响应**：`{ data }`

### `GET /api/v2/scores?action=leaderboard`

谱面排行榜（分页）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID |
| `page` | 页码（默认 1） |
| `limit` | 每页条数（默认 100，≤200） |

**成功响应**：`{ data }`

### `GET /api/v2/scores?action=user`

某用户的成绩列表（分页）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `user_id` | 用户 ID |
| `page` | 页码（默认 1） |
| `limit` | 每页条数（默认 50，≤200） |

**成功响应**：`{ data }`

### `POST /api/v2/scores?action=upload`

上传成绩　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID |
| `score` | 0–1010000 |
| `acc` | 准确率 |
| `perfect_big` | — |
| `perfect_small` | — |
| `great` | — |
| `good` | — |
| `bad` | — |
| `miss` | — |
| `max_combo` | — |

**成功响应**：`{ data, achievement }`

> rank/reality/achievement（R/AP/FC）由服务端按分数与谱面等级计算，不接受客户端传入。

---

## 游玩记录 (Records)

**`/api/v2/records`**

### `GET /api/v2/records?action=getsong`

我的某个谱面的记录（按分数排序）　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID 或 chart hash |
| `page` | — |
| `limit` | ≤100 |

**成功响应**：`{ data: { items, total } }`

### `GET /api/v2/records?action=getall`

我的全部记录（按时间排序）　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `page` | — |
| `limit` | ≤100 |

**成功响应**：`{ data: { items, total } }`

### `GET /api/v2/records?action=download`

下载记录文件　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 记录 ID |

**成功响应**：`二进制流或 302`

> 明文记录直出；仍是密文的用本地 RSA 私钥解密后返回，并回写明文。

### `POST /api/v2/records?action=upload`

上传游玩记录　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID（query） |
| `body` | 原始二进制（RSA 加密的 asar） |

**成功响应**：`{ data: { id } }`

> 每个 (用户, 谱面) 最多保留 4 条，超出按分数从低到高清理。

---

## 资源包 (Resource Packs)

**`/api/v2/resource_packs`**

### `GET /api/v2/resource_packs?action=list`

资源包列表　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `page` | — |
| `limit` | — |
| `q` | 搜索 |

**成功响应**：`{ data }`

### `GET /api/v2/resource_packs?action=detail`

资源包详情　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 资源包 ID |

**成功响应**：`{ data }`

### `GET /api/v2/resource_packs?action=download`

下载资源包　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `id` | 资源包 ID |

**成功响应**：`二进制流或 302`

### `POST /api/v2/resource_packs?action=init`

初始化上传（获取直传签名）　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `filename` | — |
| `size` | — |

**成功响应**：`{ data }`

### `POST /api/v2/resource_packs?action=finalize`

完成上传并登记　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `key` | 对象键 |
| `meta` | 资源包元信息 |

**成功响应**：`{ data }`

### `POST /api/v2/resource_packs?action=upload`

上传资源包　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `file` | 文件 |

**成功响应**：`{ data }`

### `POST /api/v2/resource_packs?action=review`

审核资源包　·　**鉴权：需 reviewer / moderator**

| 参数 | 说明 |
| --- | --- |
| `id` | — |
| `approve` | boolean |

**成功响应**：`{ data }`

---

## 审核台 (Studio)

**`/api/v2/studio`**

### `GET /api/v2/studio?action=pending`

待审核谱面（含投票数）　·　**鉴权：需 reviewer / moderator**

| 参数 | 说明 |
| --- | --- |
| `page` | — |
| `limit` | ≤200 |
| `q` | 搜索 |
| `sort` | oldest|newest |

**成功响应**：`{ data, page, limit, total }`

### `GET /api/v2/studio?action=publish-requests`

待处理上架申请　·　**鉴权：需 reviewer / moderator**

**成功响应**：`{ data }`

### `GET /api/v2/studio?action=queue`

统一审核队列　·　**鉴权：需 reviewer / moderator**

| 参数 | 说明 |
| --- | --- |
| `filter` | pending_queue|pending|publish_requests|approved|published|rejected_review|rejected_publish |
| `page` | — |
| `limit` | — |
| `q` | — |

**成功响应**：`{ data, page, limit }`

### `POST /api/v2/studio?action=vote`

谱面审核投票　·　**鉴权：需 admin / moderator**

| 参数 | 说明 |
| --- | --- |
| `chartId` | — |
| `vote` | approve|reject |

**成功响应**：`{ message, approves, rejects, status }`

> 双人通过制：approve≥2 → approved；reject≥1 → rejected。

### `POST /api/v2/studio?action=approve-publish`

上架申请投票　·　**鉴权：需 admin / moderator**

| 参数 | 说明 |
| --- | --- |
| `requestId` | — |
| `approve` | boolean |

**成功响应**：`{ message, approves, rejects, processed, approved }`

### `POST /api/v2/studio?action=request-publish`

申请上架自己的谱面　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID |

**成功响应**：`{ message }`

> 仅上传者本人，且谱面状态须已 approved。

---

## 工单 (Tickets)

**`/api/v2/tickets`**

### `GET /api/v2/tickets?action=list`

工单列表　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `scope` | mine|all（all 需版主） |
| `status` | — |
| `type` | — |
| `page` | — |
| `limit` | ≤200 |

**成功响应**：`{ data, page, limit, total }`

### `GET /api/v2/tickets?action=detail`

工单详情（含消息）　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `id` | 工单 ID |

**成功响应**：`{ data: { ticket, messages, can_manage } }`

> 非版主只能看自己的单，且看不到 is_internal 内部备注。

### `GET /api/v2/tickets?action=stats`

工单统计　·　**鉴权：需 admin / moderator**

**成功响应**：`{ data: counts }`

### `POST /api/v2/tickets?action=create`

创建工单 / 举报　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `type` | report_user|report_chart|report_resource_pack|general |
| `subject` | 标题（general 必填） |
| `content` | 正文（≤5000） |
| `targetType` | — |
| `targetId` | — |
| `attachments` | URL 数组（≤10） |

**成功响应**：`{ message, data }`

> 每用户每天 10 条；同一目标未关闭的重复举报返回 409。

### `POST /api/v2/tickets?action=reply`

回复工单　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `id` | 工单 ID |
| `content` | 正文 |
| `internal` | 内部备注（仅版主） |
| `attachments` | — |

**成功响应**：`{ message }`

### `POST /api/v2/tickets?action=claim`

认领工单　·　**鉴权：需 admin / moderator**

| 参数 | 说明 |
| --- | --- |
| `id` | 工单 ID |

**成功响应**：`{ message, data }`

### `POST /api/v2/tickets?action=resolve`

标记已解决　·　**鉴权：需 admin / moderator**

| 参数 | 说明 |
| --- | --- |
| `id` | — |
| `note` | 备注 |

**成功响应**：`{ message, data }`

### `POST /api/v2/tickets?action=reject`

驳回工单　·　**鉴权：需 admin / moderator**

| 参数 | 说明 |
| --- | --- |
| `id` | — |
| `note` | 备注 |

**成功响应**：`{ message, data }`

---

## 内容 (Content)

**`/api/v2/content`**

### `GET /api/v2/content`

公告列表 / 详情　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `type` | announcements |
| `id` | 按 ID 查 |
| `slug` | 按 slug 查 |
| `admin` | 1 时需管理员且返回正文 |

**成功响应**：`{ data }`

### `GET /api/v2/content`

团队成员（按分组）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `type` | team |

**成功响应**：`{ data }`

### `GET /api/v2/content`

作品列表 / 详情　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `type` | creations |
| `id` | — |
| `author` | 按用户名 |
| `authorId` | 按用户 ID |

**成功响应**：`{ data }`

### `GET /api/v2/content`

客户端下载列表　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `type` | downloads |

**成功响应**：`{ data }`

### `GET /api/v2/content`

评论列表　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `type` | comments |
| `target` | chart|creation |
| `targetId` | — |
| `user_id` | 查某人的评论 |
| `page` | — |
| `limit` | — |

**成功响应**：`{ data, page, limit, total }`

### `POST /api/v2/content`

发表评论　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `target` | — |
| `targetId` | — |
| `content` | — |

**成功响应**：`{ message }`

> 邮箱未验证或封禁返回 403。

### `POST /api/v2/content`

新建内容　·　**鉴权：需 admin**

**成功响应**：`{ message }`

### `PUT /api/v2/content`

编辑评论　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `id` | — |
| `content` | — |

**成功响应**：`{ message }`

### `PUT /api/v2/content`

更新内容　·　**鉴权：需 admin**

| 参数 | 说明 |
| --- | --- |
| `id` | — |

**成功响应**：`{ message }`

### `DELETE /api/v2/content`

删除评论（软删除）　·　**鉴权：需登录（仅本人）**

| 参数 | 说明 |
| --- | --- |
| `id` | — |

**成功响应**：`{ message }`

### `DELETE /api/v2/content`

删除内容　·　**鉴权：需 admin**

| 参数 | 说明 |
| --- | --- |
| `id` | — |

**成功响应**：`{ message }`

---

## 上传 (Upload)

**`/api/v2/upload`**

> 按 type 分发：avatar / evidence / file / chart-zip / chart。chart-zip 支持 CommunityREM 目录打成的 ZIP：主体为 chart.json，shaders.json 可选，音频/曲绘/轨道贴图按 meta 相对路径解析。拒绝绝对路径、盘符与 .. 穿越；同名资源歧义会报错。ZIP 单文件上限 64 MiB、总解压上限 200 MiB。

### `GET /api/v2/upload?action=avatar`

获取用户头像　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `action` | avatar |
| `userId` | 用户 ID |

**成功响应**：`图片二进制或 307 重定向`

> 默认头像直接返回 PNG；R2 头像可能重定向到 CDN。

### `POST /api/v2/upload?action=init`

初始化谱面资源清单上传　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `type` | 固定为 chart-zip |
| `action` | 固定为 init |
| `resources` | JSON 数组：[{ path, size, contentType }] |

**成功响应**：`{ packageId, prefix, resources[{ path, key, size, contentType, inline, presignedUrl? }], expiresAt }`

> 最多 200 个资源。单文件小于 3.5 MiB 且 inline 总预算足够时随 finalize 提交；否则返回 R2 presignedUrl 直传。

### `POST /api/v2/upload?action=finalize`

提交资源清单并完成谱面登记　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `type` | 固定为 chart-zip |
| `action` | 固定为 finalize |
| `packageId` | init 返回包 ID |
| `resources` | init 返回并补充 inline/key 的资源数组 |
| `title/artist/charter/difficulty/level/bpm/offset/description` | 谱面元数据 |
| `allow_ai_learning` | boolean |
| `inline 文件` | multipart 字段，字段名由 inlineFieldName(path) 生成 |

**成功响应**：`{ message, id, packageId, warning? }`

> 表单字段优先；缺失时使用包内元数据兜底。CommunityREM 的 meta.offset 为毫秒，入库自动转秒。

### `POST /api/v2/upload`

上传完整谱面 ZIP　·　**鉴权：需登录**

| 参数 | 说明 |
| --- | --- |
| `type` | 固定为 chart-zip |
| `file` | multipart ZIP 文件 |
| `title/artist/charter/difficulty/level/bpm/offset/description` | 谱面元数据 |
| `allow_ai_learning` | boolean |

**成功响应**：`{ message, id, packageId, warning? }`

> 兼容整包上传；服务端解压后同样走 resources 清单与 R2 对象存储。

---

## 工具 (Utils)

**`/api/v2/convert-zip`**

### `GET /api/v2/convert-zip`

获取谱面资源元数据（不在服务端转换或打包）　·　**鉴权：公开**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 谱面 ID；PhiZone 可使用 pz- 前缀 |
| `source` | local|phizone，默认按 ID 判断 |
| `includeChartJson` | 1 时附带原始 chart JSON |
| `inlineCover` | 1 时返回曲绘 data URL |

**成功响应**：`{ data: { chartUrl, audioUrl, coverUrl, metaUrl, extraUrl, title, isZip, chartJson?, coverData? } }`

> CommunityREM 的音频与曲绘优先按内联 meta 解析；全部包内资源通过 /api/v2/charts?action=detail 的 assets_manifest 获取。download=1 或 format=zip 返回 403。

---

## 管理员 (Admin)

**`/api/v2/admin`**

### `GET /api/v2/admin?action=stats`

站点统计　·　**鉴权：需 admin**

**成功响应**：`{ data }`

### `GET /api/v2/admin?action=users`

用户管理列表　·　**鉴权：需 admin**

| 参数 | 说明 |
| --- | --- |
| `page` | — |
| `limit` | ≤500 |
| `sort` | — |
| `order` | — |
| `role` | — |
| `status` | — |
| `q` | — |

**成功响应**：`{ data, page, limit, total }`

### `GET /api/v2/admin?action=charts`

谱面管理列表　·　**鉴权：需 admin**

| 参数 | 说明 |
| --- | --- |
| `status` | pending|approved|rejected |

**成功响应**：`{ data }`

### `PUT /api/v2/admin?action=users`

修改用户角色 / 状态　·　**鉴权：需 admin**

| 参数 | 说明 |
| --- | --- |
| `userId` | — |
| `role` | user|admin|reviewer|moderator |
| `status` | active|suspended|banned|pending |

**成功响应**：`{ message, user }`

### `PUT /api/v2/admin?action=charts`

修改谱面状态　·　**鉴权：需 admin**

| 参数 | 说明 |
| --- | --- |
| `chartId` | 或 id |
| `status` | pending|approved|rejected |

**成功响应**：`{ message }`

---

## 通用错误码

| HTTP | code 示例 | 含义 |
| --- | --- | --- |
| 400 | `invalid_request` | 参数缺失或不合法 |
| 401 | `unauthorized` | 未登录 / token 无效或过期 |
| 403 | `account_banned` / `email_unverified` / `forbidden` | 权限不足或账号状态受限 |
| 404 | `not_found` | 资源不存在 |
| 409 | `duplicate_report` / `ticket_closed` | 资源冲突 |
| 422 | — | 上传内容未通过校验（仅 records） |
| 429 | `rate_limited` | 触发频率限制 |
| 500 | `internal_error` | 服务端错误（生产不返回内部细节） |
| 502 | `github_upstream_error` | 上游（GitHub / Milkloud）异常 |
| 503 | — | 依赖功能未就绪（如未执行数据库迁移） |
