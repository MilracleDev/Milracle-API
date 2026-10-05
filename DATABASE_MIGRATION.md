# 数据库迁移（Database Migrations）

迁移脚本位于 `scripts/migrations/`，按文件名字母序（即编号序）执行，统一由 `scripts/run-migrations.js` 驱动。

## 运行机制

- **台账表**：`run-migrations.js` 会自动创建 `Migrations(name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ)`，记录已成功应用的迁移文件名；启动时跳过已记录的迁移。
- **两种迁移写法**：
  1. 新风格：`export async function up(sql) { ... }`，成功后记台账。
  2. 旧风格：`export default async function handler(req, res)`，以假 req/res 调用，返回 2xx 才记台账。
- **失败语义**：迁移抛错时进程 `exit 1`，**不写台账**，因此下次部署会从头重试该迁移——迁移必须幂等、可安全重跑。

## 构建期自动执行 + VERCEL_ENV 闸门

- `package.json` 的 `build` 脚本为：`node scripts/run-migrations.js && vite build`，即每次 Vercel 构建**先自动跑迁移**再打包前端。
- **闸门（防止预览库误改生产库）**：
  - 当 `VERCEL_ENV` 存在且 **不等于** `production`（Vercel PR 预览部署、`vercel dev` / development）→ 打印 `skip migrations for <env> build` 并直接 `exit 0`。
  - 当 `VERCEL_ENV=production`（正式部署）→ 正常执行迁移。
  - 当无 `VERCEL_ENV`（本地 `pnpm db:migrate` / CI 本地）→ 正常执行迁移。
- 迁移在构建阶段联网执行，因此 Vercel 上 `POSTGRES_URL` 与全部 `R2_*` 变量必须在**构建环境**可见（详见 README「部署与自动迁移」）。

## 本地运行

前置：Node 20+（项目要求 Node 24）、已安装依赖、`.env.local` 内含 Postgres 连接串。

```bash
pnpm install            # 或 npm ci
pnpm db:migrate         # 执行所有未应用迁移
pnpm db:init            # （首次）建表
pnpm db:all             # 建表 + 迁移
```

校验：

```bash
# 列出 Charts 列（确认迁移 28 新列存在）
node -e "import('@vercel/postgres').then(({sql})=>sql\`SELECT column_name FROM information_schema.columns WHERE table_name='charts' ORDER BY column_name\`.then(r=>console.log(r.rows)))"
```

## 关键迁移说明

### 迁移 28：`28-add-chart-package-fields.js`

谱面上架包改造（纯加列 + 放宽约束，存量行保持 NULL、代码层优雅回退）：

- `Charts.meta_url TEXT`：包内 `meta.json` 的独立公开 URL。
- `Charts.extra_url TEXT`：包内 `extra.json` 的独立公开 URL（可空）。
- `Charts.assets_manifest TEXT`：JSON 字符串，描述 `charts/{packageId}/...` 下每个资源（`{path,key,url,size,contentType,referenced?}`）。
- `Charts.file_url` 由 `NOT NULL` 改为可空：**新上传谱面不再保存原始整包 zip，也不再写 file_url**。

### 迁移 29：`29-backfill-legacy-charts.js`

一次性数据回填（对迁移 28 之前的存量谱面），逐行两个**互相独立、各自幂等**的动作：

1. **meta 回填**（仅当 `meta_url` 为空）：从 `chart.json` 内嵌 `meta` + 行内各 URL 重建 `meta.json`，上传到固定 key `charts/recovered/{id}/meta.json`，再把 `meta_url` 指向其公开 URL。**`extra_url` 保持 NULL 不动**（存量谱面无原始 zip，extra.json 不可恢复）。
2. **history 剥离**（仅当 `normalizePlayableChartBuffer` 判定 `editor.history` 为非空数组时）：用清空 `editor.history`（保留 editor 外壳）后的 buffer，**覆盖回 chart_url 原本指向的同一个 R2 对象**。`editor.history` 为空的谱面按「无 history 不执行」守卫，不会被重写（id7 体积主要来自 JSON 缩进）。

行为保证：

- 幂等：`meta_url` 已填则跳过 (a)；history 已空则 (b) 的 `changed=false` 不再写。
- 任一/逐行失败会收集并在末尾抛出 → `up()` reject → **不记台账** → 下次正式部署自动重试。
- 本地可加 `MIGRATION_DRY_RUN=1` 只打印计划、不实际写 R2/DB。

> 限制：存量谱面的原始 `extra.json` 随原始 zip 一并丢失、无法恢复；迁移 29 只回填 `meta_url`，不回填 `extra_url`。

## 相关文档

- 部署环境变量与构建要求：见 [README.md](./README.md)「部署与自动迁移」。
- 备份/恢复：见 [DATABASE_BACKUP.md](./DATABASE_BACKUP.md)。
