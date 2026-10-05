# Database Backup & Restore

## 概述 (Overview)

自动化数据库备份系统，定期将 Vercel Postgres 数据库备份到 Cloudflare R2 存储。

Automated database backup system that periodically backs up Vercel Postgres to Cloudflare R2 storage.

## 备份位置 (Backup Location)

所有备份存储在 R2 bucket 的以下路径：
All backups are stored in the R2 bucket at:

```
/db/milracle/backup-{timestamp}.sql.gz
```

## 功能特性 (Features)

- ✅ 自动压缩备份文件 (gzip)
- ✅ 保留最近 30 天的备份
- ✅ 自动清理过期备份
- ✅ 支持完整数据库恢复
- ✅ 备份所有表结构和数据
- ✅ 压缩比高（通常 > 90%）

## 使用方法 (Usage)

### 手动备份 (Manual Backup)

```bash
# 运行备份脚本
npm run backup:db

# 或直接运行
node scripts/backup-database.js
```

### 列出可用备份 (List Available Backups)

```bash
# 查看所有备份
npm run restore:db -- --list

# 或
node scripts/restore-database.js --list
```

### 恢复数据库 (Restore Database)

```bash
# 恢复指定备份
npm run restore:db -- backup-2025-12-09T10-30-00-000Z.sql.gz

# 或
node scripts/restore-database.js backup-2025-12-09T10-30-00-000Z.sql.gz
```

⚠️ **警告**: 恢复操作会覆盖当前数据库数据，请谨慎操作！

## 定时备份设置 (Scheduled Backups)

### 方案 1: Vercel Cron Jobs

在 `vercel.json` 中添加 cron 配置：

```json
{
  "crons": [
    {
      "path": "/api/cron/backup",
      "schedule": "0 2 * * *"
    }
  ]
}
```

然后创建 `/api/cron/backup.js`:

```javascript
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

export default async function handler(req, res) {
  // Verify cron secret
  if (req.headers['authorization'] !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    await execAsync('node scripts/backup-database.js');
    return res.status(200).json({ message: 'Backup completed' });
  } catch (error) {
    console.error('Backup error:', error);
    return res.status(500).json({ error: error.message });
  }
}
```

### 方案 2: GitHub Actions

创建 `.github/workflows/backup.yml`:

```yaml
name: Database Backup

on:
  schedule:
    - cron: '0 2 * * *'  # 每天凌晨 2 点 (UTC)
  workflow_dispatch:  # 允许手动触发

jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      
      - name: Setup Node.js
        uses: actions/setup-node@v3
        with:
          node-version: '20'
      
      - name: Install dependencies
        run: npm install
      
      - name: Run backup
        env:
          POSTGRES_URL: ${{ secrets.POSTGRES_URL }}
          R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
          R2_BUCKET_NAME: ${{ secrets.R2_BUCKET_NAME }}
        run: npm run backup:db
```

### 方案 3: 本地 Cron (服务器部署)

添加到 crontab:

```bash
# 每天凌晨 2 点执行备份
0 2 * * * cd /path/to/Milracle && node scripts/backup-database.js >> /var/log/milracle-backup.log 2>&1
```

## 环境变量 (Environment Variables)

确保以下环境变量已配置：

```env
# Vercel Postgres
POSTGRES_URL=postgres://...

# Cloudflare R2
R2_ACCOUNT_ID=your-account-id
R2_ACCESS_KEY_ID=your-access-key
R2_SECRET_ACCESS_KEY=your-secret-key
R2_BUCKET_NAME=your-bucket-name

# Optional: For cron authentication
CRON_SECRET=your-secret-key
```

## 备份内容 (Backup Contents)

备份包含以下表的完整数据：

- Users (用户)
- Charts (谱面)
- Scores (成绩)
- Announcements (公告)
- TeamMembers (团队成员)
- Creations (二创作品)
- Downloads (下载链接)
- Follows (关注关系)
- VerificationCodes (验证码)
- PasswordResetCodes (密码重置码)

## 最佳实践 (Best Practices)

1. **定期测试恢复**: 定期测试备份恢复流程，确保备份可用
2. **多地备份**: 考虑同时备份到多个位置（R2 + 本地）
3. **监控备份状态**: 设置告警监控备份任务的执行状态
4. **版本控制**: 保留多个版本的备份，以便回滚到特定时间点
5. **安全存储**: 确保 R2 access keys 的安全，不要提交到代码仓库

## 故障排查 (Troubleshooting)

### 备份失败

```bash
# 检查环境变量
echo $POSTGRES_URL
echo $R2_BUCKET_NAME

# 测试数据库连接
node -e "import('@vercel/postgres').then(({sql}) => sql\`SELECT 1\`.then(console.log))"

# 测试 R2 连接
node scripts/test-r2-connection.js
```

### 恢复失败

1. 检查备份文件完整性
2. 确认数据库权限
3. 查看错误日志获取详细信息

## 安全注意事项 (Security Notes)

- 备份文件包含敏感数据，确保 R2 bucket 的访问控制正确配置
- 不要在公共日志中输出完整的数据库内容
- 定期轮换 R2 access keys
- 考虑对备份文件进行加密（如需要）

## 监控和告警 (Monitoring)

建议设置以下监控：

1. 备份任务执行状态
2. 备份文件大小异常（过大或过小）
3. R2 存储空间使用情况
4. 备份失败次数

---

**维护者**: Team Milracle  
**最后更新**: 2025-12-09
