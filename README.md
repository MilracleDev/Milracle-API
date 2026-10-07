# Milracle API

Milracle 音游谱面社区的后端 API（独立仓库），运行在 **Vercel Serverless Functions**（Node 24），
公开域名为 https://api.xhsr.org.cn

端点约定：`https://api.xhsr.org.cn/api/v2/<resource>?action=<action>`

- 例：`POST /api/v2/auth?action=login`、`GET /api/v2/charts?action=list`、`POST /api/v2/tickets?action=create`（规划中）
- **前端仓库**：Milracle（Vue 3 静态站点），通过 `VITE_API_BASE=https://api.xhsr.org.cn` 指向本服务。
- **跨域**：所有响应返回 `Access-Control-Allow-Origin: *`（`api/_utils/http.js` 的 `applyCors` 统一设置并处理 OPTIONS 预检）。因此**跨域请求不携带 Cookie**，鉴权一律使用 `Authorization: Bearer <jwt>`。

## 技术栈

- Vercel Serverless Functions（`api/v2/**`），REST JSON API
- PostgreSQL（`@vercel/postgres`）
- Cloudflare R2（S3 兼容）：谱面包、封面、音频、头像、记录文件
- Redis（`ioredis`）+ 进程内短期缓存（带版本号与主动失效）
- JWT（7 天 Access Token）+ Refresh Token（90 天，轮换制）
- `jsonwebtoken`、`bcryptjs`、`nodemailer`（验证码邮件）、`adm-zip`（谱面解包）、RSA 私钥解密游玩记录

## 目录结构

```
.
├── api/v2/            # Serverless API 路由（auth/charts/user/scores/content/records/...）
│   └── _utils/        # DB/Redis/R2/日志/鉴权/谱面包处理等共享工具（含 http.js：CORS 与预检）
├── scripts/
│   ├── migrations/    # 编号数据库迁移，由 run-migrations.js 按序执行
│   ├── run-migrations.js   # 迁移运行器（带 VERCEL_ENV 闸门）
│   ├── backup-database.js / restore-database.js
│   └── validate-openapi.js # npm run check:openapi 校验脚本
├── public/avatar.png  # 头像接口的默认图（upload.js 读取 process.cwd()/public/avatar.png）
├── api-documentation.json  # OpenAPI 3.1 接口文档（version 2.0.0）
├── DATABASE_MIGRATION.md / DATABASE_BACKUP.md
└── PERFORMANCE_NOTES.md
```

## 本地开发

前置：Node 24+、pnpm 10、Postgres、Redis、Cloudflare R2 桶。

```bash
pnpm install
cp .env.example .env.local   # 填入连接串等真实值（.env.local 不入库）
pnpm dev                     # = vercel dev，在 http://localhost:3000 提供 API
pnpm db:migrate              # 执行未应用的迁移
pnpm check:openapi           # 校验 api-documentation.json 为合法 OpenAPI 3.1
```

前端联调：在 **Milracle** 仓库的 `.env.local` 里设置 `VITE_API_BASE=http://localhost:3000`；
不设置时前端开发默认也指向 `http://localhost:3000`。

## 部署（Vercel）

1. Vercel 新建项目并指向本仓库，绑定域名 **api.xhsr.org.cn**。
2. Build Command 保持默认 `pnpm build`（即 `node scripts/run-migrations.js`）：**部署时自动执行未应用的迁移**。
   - **闸门**：`VERCEL_ENV` 存在且不为 `production`（PR 预览 / vercel dev）时迁移脚本直接跳过，绝不改动生产库。
3. 环境变量（**Build Environment 与 Runtime 都要配**，迁移在构建期联网执行）：

| 变量 | 说明 | 必需 |
| --- | --- | --- |
| `POSTGRES_URL` / `DATABASE_URL` | Postgres 连接串 | 是 |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME` / `R2_PUBLIC_DOMAIN` | Cloudflare R2 | 是 |
| `REDIS_URL` | Redis 连接串（缓存/验证码/授权 state） | 是 |
| `JWT_SECRET` | Access Token 签名密钥 | 是（生产） |
| `ADMIN_SECRET` | type=file 直传管理密钥 | 是 |
| `MILRACLE_RSA_PRIVATE_KEY` | 游玩记录 RSA 私钥（PEM 原文 / 字面 `\n` / base64 单行，配置于 Vercel 环境变量，不入库） | 记录功能必需 |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_USER` / `EMAIL_PASS` | 验证码/重置邮件 SMTP | 邮件功能 |
| `MILKLOUD_CLIENT_ID` / `MILKLOUD_CLIENT_SECRET` / `MILKLOUD_REDIRECT_URI` | Milkloud OIDC | OIDC 登录 |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `GITHUB_REDIRECT_URI` | GitHub OAuth App（登录/绑定），回调 `https://milracle.xhsr.org.cn/auth/github` | GitHub 登录 |
| `FRONTEND_ORIGIN` | 前端站点源（未登录跳转登录页用），默认 `https://milracle.xhsr.org.cn` | 否 |
| `FILE_CDN_DOMAIN` | 可选 CDN 回源域名 | 否 |

## 认证与跨域要点

- 登录 `POST /api/v2/auth?action=login` 返回 7 天 JWT 与 90 天 Refresh Token（JSON body）。
- 前端在 access token 剩余不足 24h 或收到 401 时，用 `POST /api/v2/auth?action=refresh`（body `{ refreshToken }`）轮换新令牌；旧 refresh token 在服务端删除（轮换制）。
- Milkloud OIDC 的 `state` 存 Redis（`milkloud:state:<state>`，1 小时 TTL、一次性），回调在**跨域**下不再依赖 Cookie。
- `oauth-authorize` 未登录时会 302 到 `FRONTEND_ORIGIN/login`（绝对地址）。
- Cookie 通道仅对同站 / 整页导航（如 OIDC 授权跳转）有效，SPA 一律使用 Bearer。

## 工单系统

举报（用户 / 谱面 / 资源包）与通用工单统一走 `POST /api/v2/tickets?action=create`；
所有工单对**版主及以上**（admin / moderator）可见可处理，普通用户只能查看自己的工单。reviewer（审核员）仅承担谱面/资源包审核，不处理工单。

| action | 方法 | 权限 | 说明 |
| --- | --- | --- | --- |
| `create` | POST | 登录用户 | `type` = `report_user` / `report_chart` / `report_resource_pack` / `general`；举报需 `targetType` + `targetId`，通用工单需 `subject`；`attachments` 为证据 URL 数组 |
| `list` | GET | 登录用户 | `scope=mine`（默认）/ `scope=all`（仅版主及以上）；支持 `status`、`type`、`page`、`limit` |
| `detail` | GET | 本人或版主及以上 | 返回工单 + 消息流；`internal` 备注只对版主可见；超期工单在此惰性自动关闭 |
| `reply` | POST | 本人或版主及以上 | 追加回复；版主可带 `internal: true` 发内部备注（同时视为"响应"，状态推进为处理中） |
| `claim` | POST | 版主及以上 | 认领工单（写入 handler，状态 → 处理中） |
| `resolve` / `reject` | POST | 版主及以上 | 结案 / 驳回，可带 `note` |
| `stats` | GET | 版主及以上 | 各状态计数（管理台用） |

- **自动关闭**：超过一年无任何版主动作（`COALESCE(last_staff_action_at, created_at) < NOW() - INTERVAL '1 year'`）的工单，
  由每日 cron（`0 3 * * *`）调用 `/api/v2/tickets` 自动关闭为 `auto_closed`，详情接口对单条惰性兜底。
  cron 入口复用工单端点：配置了 `CRON_SECRET` 时，Vercel Cron 请求携带 `Authorization: Bearer $CRON_SECRET` 即触发批量关闭（未配置密钥时拒绝执行）。
- **防刷**：同一举报人对同一目标同时只能有一条未关闭举报（部分唯一索引，重复提交返回 409 `duplicate_report`）；
  每用户每天最多创建 10 条（Redis 计数，超限返回 429 `rate_limited`）。
- **证据附件**：`POST /api/v2/upload?type=evidence`（multipart，字段名 `file`），需登录，仅图片 / PDF，≤ 5MB，返回 `{ url }`。

## 谱面审核与审计

- **软删除**：删除谱面不物理移除，仅将 `Charts.status` 置为 `hidden`（隐藏），投票 / 上架申请 / 成绩 / 点赞 / 评论等关联数据全部保留；隐藏谱面仅 admin / moderator / reviewer 可检索与查看（上传者本人也不可见），可随时通过 `moderate restore` 恢复。
- **管理操作审计**：moderate（hide / reject / restore / re-review）、投票（vote）与上架审批（approve-publish 通过 / 打回）均写入 `ChartAuditLog` 审计表（迁移 35），可通过 `GET /api/v2/charts?action=history` 查看 `type='audit'` 事件（携带 actor_name / action / detail）。

## 文档索引

- [api-documentation.json](./api-documentation.json) — OpenAPI 3.1 接口文档（`pnpm check:openapi` 校验）
- [DATABASE_MIGRATION.md](./DATABASE_MIGRATION.md) — 迁移机制、台账、闸门
- [DATABASE_BACKUP.md](./DATABASE_BACKUP.md) — 备份/恢复说明
- [PERFORMANCE_NOTES.md](./PERFORMANCE_NOTES.md) — API 缓存、R2、索引等性能记录

## 许可证

见 [LICENSE](./LICENSE)。
