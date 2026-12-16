#!/usr/bin/env node
/**
 * test_incremental_e2e.mjs — 真实本地 Mock 上游与 Release 服务端，端到端验证：
 *   1. 真实运行 plan_run.mjs（增量规划、未变识别）
 *   2. 真实运行 build_shard.mjs（只爬取规划中的 50 项，复用 970 项）
 *   3. 真实运行 merge_catalog.mjs（输出全量、Delta、Manifest、Summary）
 *   4. 真实运行 build_sqlite_catalog.mjs（Delta 应用、Hash 损坏降级全量、网络失败零坏账原子保留）
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { buildPlan } from './plan_run.mjs';
import { parseCard } from './build_shard.mjs';
import { readCatalogFile, writeCatalogFile } from '../lib/catalog_io.mjs';
import {
  canonicalCatalog,
  catalogBytes,
  catalogHash,
  createSourceManifest,
} from '../lib/catalog_util.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-incremental-'));
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 同步端脚本（hongguo-web）默认是同级目录；按实际存在 lib/catalog_db.js 的路径挑选，
// 避免在「本仓库克隆在别处」时把路径写死。
const WEB_DIR = [process.env.HG_WEB_DIR, path.resolve(REPO_DIR, '../hongguo-web'), path.resolve(REPO_DIR, '..')]
  .filter(Boolean)
  .find((p) => fs.existsSync(path.join(p, 'lib/catalog_db.js')));

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, opts);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`Exit ${code}:\n${err || out}`));
    });
  });
}

let passed = 0;
function ok(cond, title, details = '') {
  if (!cond) {
    console.error(`❌ FAIL: ${title} ${details ? '(' + details + ')' : ''}`);
    process.exit(1);
  }
  passed++;
  console.log(`✅ PASS: ${title} ${details ? '— ' + details : ''}`);
}

async function main() {
  console.log('=== 运行真实子进程与 Mock 上游集成测试 ===\n');

  const longId = '7530119479875882009';
  const parsed = parseCard('{"seriesDetail":{"series_id":7530119479875882009,"episode_cnt":1,"series_name":"测试","celebrities":[{"celebrity_id":7429227723668591897}]}}', longId);
  ok(parsed.card?.metadata.celebrities[0].celebrity_id === '7429227723668591897', '未加引号的 19 位 ID 精确保留');
  const fullIntro = '真实简介分段\n'.repeat(25) + '  结尾 😀';
  const largeFile = path.join(testDir, 'large.json.gz');
  const largeRows = Array.from({ length: 1200 }, (_, i) => ({
    id: String(i), intro: fullIntro + '转义字符 " \\ [] {},', metadata: { categories: [{ name: '分类' }] },
  }));
  await writeCatalogFile(largeRows, largeFile);
  const decoded = await readCatalogFile(largeFile);
  ok(JSON.stringify(decoded.rows) === JSON.stringify(largeRows) &&
    gunzipSync(fs.readFileSync(largeFile)).equals(Buffer.from(JSON.stringify(largeRows))),
    '多块 JSON 的换行、中文、转义引号和嵌套数组逐字节一致');

  // 1. 基线数据构造（1000 部）
  const baseItems = [];
  const baseManifestEntries = [];
  for (let i = 1; i <= 1000; i++) {
    const id = `7600000000000000${String(i).padStart(3, '0')}`;
    const card = {
      id,
      title: `初始短剧_${i}`,
      cover: `https://p6-novel.byteimg.com/novel-pic/c_${i}.jpg`,
      intro: `简介_${i}`,
      tags: ['都市', '逆袭'],
      eps: 80,
      ch: '',
      new_at: '2026-09-28',
    };
    baseItems.push(card);
    baseManifestEntries.push([id, '2026-09-28T12:00:00+08:00', 'ok']);
  }
  const oldGone = '7600000000000001999';
  const oldMod = '2026-09-28T12:00:00+08:00';
  baseManifestEntries.push([oldGone, oldMod, 'gone']);
  const baseCatalog = canonicalCatalog(baseItems);
  const baseGz = gzipSync(catalogBytes(baseCatalog), { level: 9 });
  const baseManifest = createSourceManifest({
    tag: 'full-20261001',
    catalogHash: catalogHash(baseCatalog),
    entries: baseManifestEntries,
  });
  const baseManifestGz = gzipSync(Buffer.from(JSON.stringify(baseManifest), 'utf8'), { level: 9 });

  const baselineDir = path.join(testDir, 'baseline');
  fs.mkdirSync(baselineDir, { recursive: true });
  fs.writeFileSync(path.join(baselineDir, 'catalog.json.gz'), baseGz);
  fs.writeFileSync(path.join(baselineDir, 'source_manifest.json.gz'), baseManifestGz);

  // 2. 构造今天的 Sitemap 条目（删 10 部，改 20 部，新增 30 部）
  // 注意：分片划分在下方 Mock 服务中按 SHARD_IDS 动态切分，此处只维护全量条目
  // 注入跨 Sitemap 重复 ID 与不同 lastmod（真实官网常态），检验归一化自愈
  const reviewPlans = Array.from({ length: 7 }, (_, reviewDay) => buildPlan({
    sitemaps: [{ shard: 1, entries: [[oldGone, oldMod]] }], reviewDay,
    baselineManifest: createSourceManifest({ tag: 'prior', catalogHash: 'unused', entries: [[oldGone, oldMod, 'gone']] }),
  }));
  ok(reviewPlans.filter(p => p.summary.total_fetch === 1 && !p.unchanged).length === 1
    && reviewPlans.filter(p => p.unchanged && p.summary.total_carried_gone === 1).length === 6,
    '未改日期的下架剧每周只复查一次');
  const manual = buildPlan({
    baselineManifest: baseManifest, refreshIds: [baseItems[0].id],
    sitemaps: [{ shard: 1, entries: baseManifestEntries.map(([id, mod]) => [id, mod]) }],
  });
  ok(!manual.unchanged && manual.summary.total_fetch === 1, '手动补录只刷新所选 ID');
  const currentEntries = [{ id: oldGone, mod: oldMod }];
  const retryPlan = buildPlan({
    sitemaps: [{ shard: 1, entries: [[oldGone, '2026-10-02'], ['123', oldMod]] }],
    baselineManifest: { entries: [[oldGone, oldMod, 'gone'], ['123', oldMod, 'invalid']] },
  });
  ok(retryPlan.summary.total_fetch === 2 && !retryPlan.unchanged, '修改过的下架项与临时失败项均重试');
  for (let i = 1; i <= 1000; i++) {
    if (i <= 10) continue; // 删除 1..10
    const id = `7600000000000000${String(i).padStart(3, '0')}`;
    const mod = (i >= 11 && i <= 30) ? '2026-10-02T12:00:00+08:00' : '2026-09-28T12:00:00+08:00';
    currentEntries.push({ id, mod });
  }
  for (let i = 1001; i <= 1030; i++) {
    const id = `7600000000000000${String(i).padStart(3, '0')}`;
    currentEntries.push({ id, mod: '2026-10-02T12:00:00+08:00' });
  }

  // 跨分片追加 2 条已存在 ID 的旧记录，验证 Planner 会自动按最新 lastmod 去重，不重复抓取也不抛错
  currentEntries.push({ id: '7600000000000000015', mod: '2026-09-01T00:00:00+08:00' });
  currentEntries.push({ id: '7600000000000000025', mod: '2026-09-01T00:00:00+08:00' });

  // 3. 启动 Mock 上游服务（提供 Sitemap 总索引、分片与 Player SSR loader 响应）
  // 故意用【非 26、非连续】的分片集（含 28/30），证明规划器读的是索引而非任何写死值：
  // 若代码仍写死 1..26，会漏掉 28/30、并多拉不存在的 3/5/6…，本测试即失败。
  const SHARD_IDS = [1, 2, 4, 7, 11, 16, 22, 28, 30];
  let upstreamRequests = 0;
  const requestedPlayerIds = new Set();

  const upstreamServer = http.createServer((req, res) => {
    upstreamRequests++;
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/sitemap/hongguoduanju/index.xml') {
      const host = `http://${req.headers.host}`;
      const xml = `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
        SHARD_IDS.map((s) => `<sitemap><loc>${host}/sitemap/hongguoduanju/index${s}.xml</loc><lastmod>2026-10-02T12:00:00+08:00</lastmod></sitemap>`).join('') +
        `</sitemapindex>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(xml);
      return;
    }
    const sitemapMatch = url.pathname.match(/^\/sitemap\/hongguoduanju\/index(\d+)\.xml$/);
    if (sitemapMatch) {
      const s = Number(sitemapMatch[1]);
      const slice = currentEntries.filter((_, idx) => SHARD_IDS[idx % SHARD_IDS.length] === s);
      const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
        slice.map((it) => `<url><loc>https://hongguoduanju.com/player/${it.id}</loc><lastmod>${it.mod}</lastmod></url>`).join('') +
        `</urlset>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(xml);
      return;
    }

    const playerMatch = url.pathname.match(/^\/player\/(\d+)$/);
    if (playerMatch) {
      const id = playerMatch[1];
      requestedPlayerIds.add(id);
      const numId = Number(id.slice(-4));
      const payload = {
        isSuccess: true,
        req: { cookie: 'DO_NOT_EXPORT' }, protectedPlayback: 'DO_NOT_EXPORT',
        seriesSocialInfo: { series_favorite_count: '0' },
        episodeSocialInfo: { episode_like_count: '37', reviews: { total_count: '59', reviews: ['DO_NOT_EXPORT'] } },
        publicVideoSeo: { width: 720, height: 1280, durationSeconds: 99, itemId: 'v1', private: 'DO_NOT_EXPORT' },
        vid: 'v1', episodeSummaries: [{ episode: 1, summary: '第一集' }],
        seriesDetail: {
          series_name: numId > 1000 ? `新剧_${numId}` : `已改剧名_${numId}`,
          episode_cnt: 100,
          series_cover: `https://p3-novel.byteimg.com/novel-pic/img_${id}.jpg`,
          series_intro: fullIntro,
          series_id: id,
          record_number: '备案-123',
          accessible_episode_cnt: 8, pay_type: 0, episode_right_text: '已完结',
          celebrities: [{ celebrity_id: longId, nickname: '演员', avatar: 'https://example.com/image', sub_title: '角色', is_label: false }],
          season_info: { series_group_id: longId },
          series_episode_info: { episode_cnt: 100, episode_total_cnt: 102, series_status: 1 },
          vid_list: ['v1', 'v2'],
          tags: ['都市', '豪门', '重生', '爱情', '逆袭', '悬疑', '家庭', '剧情'],
          first_visible_time: Math.floor(new Date('2026-10-02T12:00:00Z').getTime() / 1000),
        },
      };
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(JSON.stringify(payload) + '\ndata:\n{}');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstreamServer.address().port;
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;

  try {
    // 4. 执行真实 plan_run.mjs（通过 HTTP 访问 mock 上游）
    const planDir = path.join(testDir, 'plan');
    await run(process.execPath, [
      path.join(REPO_DIR, 'scripts/plan_run.mjs'),
      '--out-dir', planDir,
      '--baseline-manifest', path.join(baselineDir, 'source_manifest.json.gz'),
      '--site', upstreamBase,
      '--parts', '4',
      '--mode', 'incremental',
    ]);

    const plan = JSON.parse(fs.readFileSync(path.join(planDir, 'plan.json'), 'utf8'));
    ok(plan.summary.total_fetch === 50, '真实上游下 Planner 精确规划 50 项任务', `fetch=${plan.summary.total_fetch}`);
    ok(
      Array.isArray(plan.shard_ids) && JSON.stringify(plan.shard_ids) === JSON.stringify(SHARD_IDS),
      'Planner 从总索引动态发现全部分片（非写死 26）',
      `shard_ids=[${plan.shard_ids}]`
    );

    // 5. 执行真实 build_shard.mjs（按索引发现的全部分片 × 4 parts）
    const shardsDir = path.join(testDir, 'shards');
    for (const s of SHARD_IDS) {
      for (let p = 0; p < 4; p++) {
        const planFile = path.join(planDir, `plan_${s}_${p}.json`);
        await run(process.execPath, [
          path.join(REPO_DIR, 'scripts/build_shard.mjs'),
          '--shard', String(s),
          '--part', String(p),
          '--plan-file', planFile,
          '--site', upstreamBase,
          '--out-dir', shardsDir,
          '--concurrency', '4',
          '--delay', '5',
        ]);
      }
    }

    ok(requestedPlayerIds.size === 50, 'build_shard 真实只向 HTTP 上游发起了 50 次剧集请求', `实测请求 ${requestedPlayerIds.size} 部 (零冗余抓取)`);

    // 6. 执行真实 merge_catalog.mjs
    const distDir = path.join(testDir, 'dist');
    await run(process.execPath, [
      path.join(REPO_DIR, 'scripts/merge_catalog.mjs'),
      '--plan-file', path.join(planDir, 'plan.json'),
      '--in-dir', shardsDir,
      '--out-dir', distDir,
      '--baseline-catalog', path.join(baselineDir, 'catalog.json.gz'),
      '--to-tag', 'full-20261002', '--require-complete-reports',
    ]);

    const summary = JSON.parse(fs.readFileSync(path.join(distDir, 'summary.json'), 'utf8'));
    const saved = JSON.parse(gunzipSync(fs.readFileSync(path.join(distDir, 'catalog.json.gz'))));
    const changes = JSON.parse(gunzipSync(fs.readFileSync(path.join(distDir, 'catalog.delta.json.gz'))));
    ok(summary.metadata.enriched === 50 && summary.metadata.legacy === 970 &&
      saved.filter(c => !c.metadata).length === 970, '旧卡片无虚构字段，仅成功抓取的条目记为已升级');
    for (const list of [changes.added, changes.modified]) {
      const row = list[0], m = row.metadata;
      ok(row.intro === fullIntro && m.record_number === '备案-123' && m.first_visible_time > 0 &&
        m.celebrities[0].celebrity_id === longId && m.episode_right_text === '已完结' && m.pay_type === 0 &&
        m.accessible_episode_cnt === 8 && m.series_episode_info.episode_total_cnt === 102 &&
        m.season_info.series_group_id === longId && m.series_social_info.series_favorite_count === '0' &&
        m.episode.episode_like_count === '37' && m.episode.review_count === '59' && m.episode.durationSeconds === 99 &&
        m.vid_list.length === 2 && m.episode_summaries[0].summary === '第一集' &&
        !JSON.stringify(row).includes('DO_NOT_EXPORT'), '增量保留完整简介、演员、备案、收藏和分集统计，排除私有字段');
    }
    const next = JSON.parse(gunzipSync(fs.readFileSync(path.join(distDir, 'source_manifest.json.gz'))));
    const nextPlan = buildPlan({ sitemaps: [{ shard: 1, entries: plan.sitemap_entries }], baselineManifest: next });
    ok(!requestedPlayerIds.has(oldGone) && summary.quality.carried_gone === 1 && summary.quality.missing === 0
      && nextPlan.unchanged && !nextPlan.summary.total_fetch, '已确认下架项无变化时不请求，不记缺口，次日沿用');
    ok(JSON.parse(gunzipSync(fs.readFileSync(path.join(distDir, 'catalog.delta.json.gz')))).added[0].tags.length === 8,
      '增量保留第七个及以后的题材标签');
    const deltaSummary = JSON.parse(fs.readFileSync(path.join(distDir, 'delta.summary.json'), 'utf8'));
    ok(summary.catalog_total === 1020, '真实产物条目数完全正确', `1020 条`);
    ok(deltaSummary.added_count === 30 && deltaSummary.modified_count === 20 && deltaSummary.deleted_count === 10, '真实产物 Delta 增删改精准', `+30 / ~20 / -10`);
    ok(
      summary.tag === deltaSummary.to_tag && summary.catalog_hash === deltaSummary.to_catalog_hash
        && deltaSummary.from_tag !== deltaSummary.to_tag
        && deltaSummary.from_catalog_hash === catalogHash(baseCatalog),
      '不可变目标 tag 与 delta 两端哈希均正确',
      `${deltaSummary.from_tag} -> ${deltaSummary.to_tag}`
    );

    const baseSummaryPath = path.join(baselineDir, 'summary.json');
    fs.writeFileSync(baseSummaryPath, JSON.stringify({
      schema: baseManifest.schema, tag: baseManifest.tag, catalog_hash: baseManifest.catalog_hash, catalog_total: baseCatalog.length,
    }));
    const applied = path.join(testDir, 'applied.json.gz');
    const applyArgs = [
      path.join(REPO_DIR, 'scripts/apply_delta.mjs'), path.join(baselineDir, 'catalog.json.gz'),
      baseSummaryPath, applied, path.join(distDir, 'summary.json'), path.join(distDir, 'catalog.delta.json.gz'),
    ];
    await run(process.execPath, applyArgs);
    ok(gunzipSync(fs.readFileSync(applied)).equals(fs.readFileSync(path.join(distDir, 'catalog.json'))),
      '离线增量应用与发布全量逐字节一致');
    const broken = path.join(testDir, 'corrupt.delta.gz');
    fs.writeFileSync(broken, 'corrupt');
    const rejected = path.join(testDir, 'rejected.json.gz');
    let rejectedCorrupt = false;
    try {
      await run(process.execPath, [...applyArgs.slice(0, 3), rejected, applyArgs[4], broken]);
    } catch (e) { rejectedCorrupt = /SHA256/.test(String(e)); }
    ok(rejectedCorrupt && !fs.existsSync(rejected), '损坏增量不会写出目录');

    const reportFile = path.join(shardsDir, fs.readdirSync(shardsDir).find(n => n.endsWith('_report.json')));
    const originalReport = fs.readFileSync(reportFile);
    const partial = JSON.parse(originalReport);
    partial.assigned += 1;
    fs.writeFileSync(reportFile, JSON.stringify(partial));
    let rejectedPartial = false;
    try {
      await run(process.execPath, [
        path.join(REPO_DIR, 'scripts/merge_catalog.mjs'), '--require-complete-reports',
        '--plan-file', path.join(planDir, 'plan.json'), '--in-dir', shardsDir,
        '--out-dir', path.join(testDir, 'dist_partial'),
        '--baseline-catalog', path.join(baselineDir, 'catalog.json.gz'),
      ]);
    } catch (e) { rejectedPartial = /分片未完成/.test(String(e)); }
    finally { fs.writeFileSync(reportFile, originalReport); }
    ok(rejectedPartial, '禁止把采样或任务数量不一致的报告当作正式分片复用');

    // 错计划/错基线必须在 merge 早期失败，不能生成看似有效的 delta。
    const badPlanPath = path.join(testDir, 'plan', 'plan_bad_baseline.json');
    const badPlan = JSON.parse(fs.readFileSync(path.join(planDir, 'plan.json'), 'utf8'));
    badPlan.from_catalog_hash = 'stale-or-mismatched-hash';
    fs.writeFileSync(badPlanPath, JSON.stringify(badPlan));
    let mismatchedBaselineRejected = false;
    try {
      await run(process.execPath, [
        path.join(REPO_DIR, 'scripts/merge_catalog.mjs'),
        '--plan-file', badPlanPath,
        '--in-dir', shardsDir,
        '--out-dir', path.join(testDir, 'dist_bad_baseline'),
        '--baseline-catalog', path.join(baselineDir, 'catalog.json.gz'),
        '--to-tag', 'unique-rejected-target',
      ]);
    } catch (e) { mismatchedBaselineRejected = /计划基线哈希/.test(String(e)); }
    ok(mismatchedBaselineRejected, '计划基线与实际 catalog 哈希不一致时拒绝合并');

    // 仅 6 条新增抓取失败，就会超过 1021 条站点地图的 0.5% 门槛。
    const incomplete = path.join(testDir, 'incomplete');
    fs.mkdirSync(incomplete);
    const excluded = new Set(JSON.parse(fs.readFileSync(path.join(distDir, 'catalog.delta.json'))).added.slice(0, 6).map(c => c.id));
    for (const name of fs.readdirSync(shardsDir)) {
      const value = JSON.parse(fs.readFileSync(path.join(shardsDir, name)));
      const kept = Array.isArray(value) ? value.filter(c => !excluded.has(c.id)) : value;
      fs.writeFileSync(path.join(incomplete, name), JSON.stringify(kept));
    }
    let overThreshold = false;
    try {
      await run(process.execPath, [
        path.join(REPO_DIR, 'scripts/merge_catalog.mjs'),
        '--plan-file', path.join(planDir, 'plan.json'), '--in-dir', incomplete,
        '--out-dir', path.join(testDir, 'dist_incomplete'),
        '--baseline-catalog', path.join(baselineDir, 'catalog.json.gz'),
      ]);
    } catch (e) { overThreshold = /异常缺口 6 超过 0\.5%/.test(String(e)); }
    ok(overThreshold, '异常缺口超过 0.5% 仍阻止发布');

    // 6b. 审计模式（full 全量抓取 + 携带基线）也必须产出 Delta
    //     —— 这是"周日/手动全量不再让下游退化为 80MB 全量"的核心保障，必须真实跑通
    const auditPlanDir = path.join(testDir, 'plan_audit');
    await run(process.execPath, [
      path.join(REPO_DIR, 'scripts/plan_run.mjs'),
      '--out-dir', auditPlanDir,
      '--baseline-manifest', path.join(baselineDir, 'source_manifest.json.gz'),
      '--site', upstreamBase,
      '--parts', '4',
      '--mode', 'full',
    ]);
    const auditPlan = JSON.parse(fs.readFileSync(path.join(auditPlanDir, 'plan.json'), 'utf8'));
    ok(
      auditPlan.mode === 'full' && auditPlan.from_tag === 'full-20261001' && auditPlan.from_catalog_hash === catalogHash(baseCatalog),
      '审计模式 plan 仍保留 from_tag / from_catalog_hash',
      `mode=${auditPlan.mode} from=${auditPlan.from_tag} fetch=${auditPlan.summary.total_fetch}`
    );

    ok(!auditPlan.carried_gone.length && auditPlan.summary.total_fetch === 1021, '手动全量重新核实下架项');
    const auditShardsDir = path.join(testDir, 'shards_audit');
    for (const s of SHARD_IDS) {
      for (let p = 0; p < 4; p++) {
        await run(process.execPath, [
          path.join(REPO_DIR, 'scripts/build_shard.mjs'),
          '--shard', String(s), '--part', String(p),
          '--plan-file', path.join(auditPlanDir, `plan_${s}_${p}.json`),
          '--site', upstreamBase,
          '--out-dir', auditShardsDir,
          '--concurrency', '4', '--delay', '5',
        ]);
      }
    }
    const auditDistDir = path.join(testDir, 'dist_audit');
    await run(process.execPath, [
      path.join(REPO_DIR, 'scripts/merge_catalog.mjs'),
      '--plan-file', path.join(auditPlanDir, 'plan.json'),
      '--in-dir', auditShardsDir,
      '--out-dir', auditDistDir,
      '--baseline-catalog', path.join(baselineDir, 'catalog.json.gz'),
      '--to-tag', 'full-20261004',
    ]);
    const auditSummary = JSON.parse(fs.readFileSync(path.join(auditDistDir, 'summary.json'), 'utf8'));
    const auditDelta = JSON.parse(fs.readFileSync(path.join(auditDistDir, 'delta.summary.json'), 'utf8'));
    ok(auditSummary.has_delta === true, '审计模式 summary.has_delta 为 true', `has_delta=${auditSummary.has_delta}`);
    ok(
      auditDelta.from_tag === 'full-20261001' && auditDelta.to_tag === 'full-20261004',
      '审计模式(full 全量抓取 + 基线)依然产出 Delta 增量包',
      `from=${auditDelta.from_tag} to=${auditDelta.to_tag} +${auditDelta.added_count}/~${auditDelta.modified_count}/-${auditDelta.deleted_count}`
    );

    // 7. 启动 Mock Release 服务测试 Web 端 build_sqlite_catalog.mjs
    if (!WEB_DIR) {
      console.log(`本仓库 ${passed} 项测试通过。未找到 hongguo-web，跳过可选的 SQLite 同步测试。`);
      return;
    }
    const webDataDir = path.join(testDir, 'web_data');
    fs.mkdirSync(webDataDir, { recursive: true });
    const dbPath = path.join(webDataDir, 'hongguo_catalog.db');
    // 初始化本地 SQLite 处于基线状态（1000 部，版本 hash 对齐 baseCatalog）
    const { CatalogDatabase } = await import(pathToFileURL(path.join(WEB_DIR, 'lib/catalog_db.js')));
    let initDb = new CatalogDatabase(dbPath);
    initDb.rebuildAll(baseCatalog, { hash: catalogHash(baseCatalog), tag: 'full-20261001' });
    try { initDb.db.close(); } catch {}

    let mockReleaseFailMode = null; // null | 'corrupt_delta' | 'all_fail'
    const releaseServer = http.createServer((req, res) => {
      const filename = path.basename(req.url);
      if (mockReleaseFailMode === 'all_fail') {
        res.writeHead(500);
        res.end('Mock release server down');
        return;
      }
      if (mockReleaseFailMode === 'corrupt_delta' && filename.includes('delta')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from('corrupted delta content'));
        return;
      }
      const filePath = path.join(distDir, filename);
      if (fs.existsSync(filePath)) {
        res.writeHead(200, { 'Content-Type': filename.endsWith('.gz') ? 'application/octet-stream' : 'application/json' });
        fs.createReadStream(filePath).pipe(res);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise((resolve) => releaseServer.listen(0, '127.0.0.1', resolve));
    const releasePort = releaseServer.address().port;
    const releaseBase = `http://127.0.0.1:${releasePort}`;
    const buildSqliteScript = path.join(WEB_DIR, 'scripts/build_sqlite_catalog.mjs');

    try {
      // 7a. 正常增量同步（使用真实 build_sqlite_catalog.mjs，落地 SQLite + FTS）
      await run(process.execPath, [buildSqliteScript], {
        env: { ...process.env, HG_DB_PATH: dbPath, HG_RELEASE_BASE: releaseBase },
      });
      const webSum1 = JSON.parse(fs.readFileSync(path.join(webDataDir, 'catalog.full.summary.json'), 'utf8'));
      ok(webSum1.sync_mode === 'delta' && webSum1.catalog_total === 1020, 'Web 端真实拉取 Delta 并完成原子落库', `mode=${webSum1.sync_mode} count=${webSum1.catalog_total}`);

      // 7b. Delta 损坏时失败退出，保留本地库且不下载全量
      mockReleaseFailMode = 'corrupt_delta';
      // 重置本地 SQLite 回基线状态
      initDb = new CatalogDatabase(dbPath);
      initDb.rebuildAll(baseCatalog, { hash: catalogHash(baseCatalog), tag: 'full-20261001' });
      try { initDb.db.close(); } catch {}

      let corruptDeltaFailed = false;
      try {
        await run(process.execPath, [buildSqliteScript], {
          env: { ...process.env, HG_DB_PATH: dbPath, HG_RELEASE_BASE: releaseBase },
        });
      } catch { corruptDeltaFailed = true; }
      const afterCorruptDelta = new CatalogDatabase(dbPath);
      const corruptDeltaPreserved = corruptDeltaFailed
        && afterCorruptDelta.count() === baseCatalog.length
        && afterCorruptDelta.getMeta('catalog:hash') === catalogHash(baseCatalog)
        && !fs.readFileSync(path.join(webDataDir, 'catalog.full.summary.json'), 'utf8').includes('full-fallback');
      try { afterCorruptDelta.db.close(); } catch {}
      ok(corruptDeltaPreserved, 'Delta 损坏时停止，不自动下全量，原库哈希不变');

      // 7c. 全部下载失败时保证本地旧数据绝对不被破坏（零坏账）
      mockReleaseFailMode = 'all_fail';
      const beforeDb = new CatalogDatabase(dbPath);
      const beforeCount = beforeDb.count();
      const beforeHash = beforeDb.getMeta('catalog:hash');
      try { beforeDb.db.close(); } catch {}

      let syncFailed = false;
      try {
        await run(process.execPath, [buildSqliteScript], {
          env: { ...process.env, HG_DB_PATH: dbPath, HG_RELEASE_BASE: releaseBase },
        });
      } catch {
        syncFailed = true;
      }
      const afterDb = new CatalogDatabase(dbPath);
      const afterCount = afterDb.count();
      const afterHash = afterDb.getMeta('catalog:hash');
      try { afterDb.db.close(); } catch {}
      ok(syncFailed && beforeCount === afterCount && beforeHash === afterHash, '网络完全失败时保留旧 SQLite 库不变，零坏账', `count=${afterCount}`);

      console.log(`\n🎉 ALL_END_TO_END_REAL_UPSTREAM_TESTS_PASS: ${passed} 项真实子进程/HTTP 交互测试全部通过！`);
    } finally {
      releaseServer.close();
    }
  } finally {
    upstreamServer.close();
  }
}

main().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
