# hongguo-data

本仓库从 [wmefanit/hongguo-data](https://github.com/wmefanit/hongguo-data) 分支维护，按日发布红果短剧公开元数据。只处理剧集索引，不下载正片。

## 每日更新

[Daily Hongguo Catalog](https://github.com/PinkuSaki/hongguo-data/actions/workflows/build-all-shards.yml) 在默认分支每天中午 12:32（北京时间、台北时间，即 UTC 04:32）计划执行，实际启动时间取决于 GitHub 排队。也可手动选择 `Run workflow`。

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

## 播放页元数据

原有 `id`、`title`、`cover`、`intro`、`tags`、`eps`、`ch`、`new_at` 字段保留。新抓取的 `intro` 保存接口返回的完整文本，包括换行。题材标签不设个数上限。原有 `ch` 仍是兼容占位，`new_at` 仍按 UTC 取日期。

新抓取记录带有 `metadata.version = 1`。各字段均来自同一次公开播放器请求，按接口实际返回情况保存。缺失与数值 0、空数组的含义不同。剧集和演员等长 ID 按字符串保存。

| `metadata` 下的字段 | 内容 |
| --- | --- |
| `captured_at`、`first_visible_time` | 本次抓取时间和接口原始首次可见时间戳 |
| `record_number`、`pay_type`、`episode_right_text`、`accessible_episode_cnt` | 备案号、付费类型、剧集说明、可看集数 |
| `series_episode_info`、`season_info` | 当前集数、总集数、剧集状态和系列关联 |
| `celebrities` | 演员 ID、昵称、头像链接、副标题和标签标志 |
| `series_social_info` | 整部剧的收藏数，以及响应中实际提供的其他剧集指标 |
| `vid_list`、`episode_summaries`、`categories` | 本次返回的部分分集 ID、分集摘要和分类，不保证覆盖全部集数 |
| `episode` | 当前分集 ID、点赞数、评论总数、时长、尺寸及海报链接等 |

收藏数等是抓取时的快照，未重新抓取的剧目不会刷新这些值。分集的互动数字不能当作整部剧的总数。不会保存请求上下文、播放凭据、评论正文和评论者资料，也不额外请求详情页。

旧版卡片仍保留原始字节，可能只含 50 字简介和 6 个标签。查看 `summary.json` 中的 `metadata.enriched` 和 `metadata.legacy` 可了解新旧格式覆盖量。新格式不代表每个可选字段都有值。

手动执行日更时可在 `refresh_ids` 填写仍在站点地图中的剧集 ID，用英文逗号分隔，和常规增量一起补抓。留空只执行常规日更。需要复用已完成的首次运行时，单独填写 `merge_run_id`，仅重新合并原始分片。缺失报告、抽样、基线变化、整批失败或缺口超过门槛都会阻止发布。

## 本地应用增量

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
