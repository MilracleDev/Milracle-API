# Performance Notes (API)

> 前端侧的打包/渲染性能说明见 Milracle 仓库的 PERFORMANCE_NOTES.md。

## 谱面资源与 history 剥离

- 谱面上传改为解包后逐对象上传 R2（`charts/{packageId}/...`），并以 `assets_manifest` 清单管理，不再在服务端保存/打包整包 zip。
- `GET /api/v2/convert-zip` 只返回轻量元数据（chartUrl/audioUrl/coverUrl/metaUrl/extraUrl），**服务端打包 zip 已禁用（download=1 / format=zip 返回 403）**，避免服务端大对象打包造成的 CPU/内存峰值。
- 迁移 29 会对存量谱面执行 **history 剥离**：仅当 `editor.history` 为非空数组时，把清空 history（保留 editor 外壳）后的 chart JSON 覆盖回原 R2 对象，显著减小播放器拉取的谱面 JSON 体积；`editor.history` 为空的谱面按守卫不被重写。

## 数据库索引

### Follows 表索引（用户列表聚合）

`api/v2/user.js` 用 `GROUP BY` 的 LEFT JOIN 替代了 N+1 子查询，建议在 `Follows` 表上存在以下索引：

```sql
CREATE INDEX IF NOT EXISTS idx_follows_following_id ON Follows(following_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower_id ON Follows(follower_id);
```

这两个索引让计数聚合走索引查找而非全表扫描。

## API 缓存与日志

- 谱面列表/详情/历史走 Redis + 进程内短期本地缓存（默认本地 TTL 30s），上传、删除、审核投票、发布审批、管理员状态更新会主动失效对应缓存；convert-zip 采用 stale-while-revalidate 降低尾延迟。
- 所有 API 使用 `api/_utils/logger.js`：生产环境（`NODE_ENV === 'production'`）减少日志 I/O，开发环境保留调试输出。

## 监控与后续优化方向

1. 在生产日志中观察 API 响应时间与 DB 查询耗时。
2. 关注谱面详情/列表缓存命中率与失效是否及时。
3. 如需进一步优化，可考虑高频接口的响应缓存头、用户统计的 Redis 缓存、DB 连接池、大列表分页。
