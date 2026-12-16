#!/usr/bin/env node
/**
 * 离线应用连续的 Release 增量。只写新文件，交由调用方在验证成功后切换目录和摘要。
 * node scripts/apply_delta.mjs catalog.json.gz summary.json next.json.gz summary-1.json delta-1.gz [...]
 */
import fs from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { CATALOG_SCHEMA, applyDeltaToCatalog, sha256Hex } from '../lib/catalog_util.js';

function check(value, message) {
  if (!value) throw new Error(message);
}

function parseSummary(file) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  check(s.schema === CATALOG_SCHEMA && s.tag && s.catalog_hash && s.catalog_total > 0, '版本摘要无效');
  return s;
}

function loadCatalog(file, summary) {
  const raw = gunzipSync(fs.readFileSync(file));
  check(sha256Hex(raw) === summary.catalog_hash, '本地全量文件与版本摘要哈希不一致');
  const list = JSON.parse(raw);
  check(Array.isArray(list) && list.length === summary.catalog_total, '本地总数不符');
  return list;
}

function main([catalogFile, baseFile, output, ...steps]) {
  check(output && steps.length && steps.length % 2 === 0, '参数需要包括全量文件、本地摘要、输出文件以及各版摘要与增量文件对');
  let base = parseSummary(baseFile);
  let catalog = loadCatalog(catalogFile, base);
  const visited = new Set([base.tag]);
  for (let i = 0; i < steps.length; i += 2) {
    const next = parseSummary(steps[i]);
    const meta = next.delta;
    check(next.has_delta && meta && !visited.has(next.tag), '增量缺失或循环引用');
    const gz = fs.readFileSync(steps[i + 1]);
    check(sha256Hex(gz) === meta.delta_sha256, '增量包 SHA256 校验失败');
    const delta = JSON.parse(gunzipSync(gz));
    for (const item of [meta, delta]) {
      check(item.from_tag === base.tag && item.to_tag === next.tag, '增量标签断链');
      check(item.from_catalog_hash === base.catalog_hash && item.to_catalog_hash === next.catalog_hash,
        '增量目录哈希断链');
      check(item.from_count === catalog.length && item.to_count === next.catalog_total, '增量首尾总数不符');
    }
    for (const key of ['added', 'modified', 'deleted']) {
      check(Array.isArray(delta[key]) && delta[key].length === meta[key + '_count'], '增删改数量不符');
    }
    catalog = applyDeltaToCatalog(catalog, delta);
    // applyDeltaToCatalog 已规范化、排序，直接校验最终写入的字节。
    const bytes = Buffer.from(JSON.stringify(catalog));
    check(sha256Hex(bytes) === next.catalog_hash, '应用增量后目录哈希不符');
    visited.add(next.tag);
    base = next;
    if (i + 2 === steps.length) {
      fs.writeFileSync(output, gzipSync(bytes, { level: 6 }), { flag: 'wx' });
    }
    console.log(next.tag, catalog.length, next.catalog_hash);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
