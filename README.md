# hongguo-data

本仓库从 [wmefanit/hongguo-data](https://github.com/wmefanit/hongguo-data) 分支维护，按日发布红果短剧公开元数据。只处理剧集索引，不下载正片。

## 每日更新

[Daily Hongguo Catalog](https://github.com/PinkuSaki/hongguo-data/actions/workflows/build-all-shards.yml) 在默认分支每天 UTC 19:00（北京时间、台北时间次日 03:00）计划执行，实际启动时间取决于 GitHub 排队。也可手动选择 `Run workflow`。

- 首次从上游固定版本 `full-20261214-49244258815-1` 起步，之后沿用本仓库最新正式版。下载或校验失败就停止。
- 默认 `incremental`，按最新 Sitemap 的 ID 去重，抓取新增、修改和先前失败的条目。上次明确返回 404 或 410 且修改时间相同的记录按 ID 分七组，每天轮查一组以发现恢复上架的剧集，其余沿用 `gone`。手动 `full` 会重新核实所有条目。
- 动态发现分片，最多同时运行 4 个抓取任务。每个任务默认并发 6，可设为 1 到 10。手动设置 `limit` 大于 0 只采样，设置 `publish=false` 只构建。
- 按站点地图保留当前在列的剧集。临时失败时保留已有卡片，记录为 `invalid`，下次重试。缺失卡片超过当前站点地图的 0.5%、整批失败或校验失败时停止发布。目录哈希未变化时跳过发布。
- 每次发布使用独立标签 `full-YYYYMMDD-运行ID-尝试次数`。不要删除已发布的版本或重用标签。

## 下载与增量同步

从 [最新 Release](https://github.com/PinkuSaki/hongguo-data/releases/latest) 读取 `summary.json`，再按其中的 `tag` 从对应版本下载所需文件，避免下载过程中最新版本变化。

| 文件 | 用途 |
| --- | --- |
| `catalog.json.gz` | 完整目录，解压后的原始字节 SHA256 对应 `catalog_hash` |
| `catalog.delta.json.gz` | 该版新增、修改、删除，压缩包 SHA256 对应 `delta.delta_sha256` |
| `summary.json` | 版本、条目数、哈希、质量统计及增量摘要 |
| `delta.summary.json` | 增量起止版本、哈希、增删改数量 |
| `source_manifest.json.gz` | 供下一轮规划使用，记录 ID、修改时间和状态 |

剧集字段有 `id`（字符串）、`title`、`cover`、`intro`（前 50 字）、`tags`、`eps`、`ch`、`new_at`。后续抓取保留完整题材标签，复用的旧记录仍为旧版标签。

已有全量目录与配套摘要后，只需下载相邻版本的摘要和增量。用 Node.js 运行以下命令，生成新文件。若落后多版，按先后顺序追加每版的摘要与增量路径。

```bash
node --max-old-space-size=4096 scripts/apply_delta.mjs catalog.json.gz summary.json next.json.gz new/summary.json new/catalog.delta.json.gz
```

命令检查每一版的标签、增量包哈希、条数及应用后目录哈希。成功后将新文件和最新摘要一起保存为下次基线。断链时请使用同一版本的完整目录与摘要重新初始化。

## 本地验证

```bash
node scripts/test_incremental_e2e.mjs
```

测试通过本地 HTTP 服务模拟站点和发布数据。若有配套的 hongguo-web 工程，可设置 `HG_WEB_DIR` 以额外验证其 SQLite 同步。
