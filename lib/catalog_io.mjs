// 保持现有紧凑 JSON 的字节序。只按批解码顶层卡片，避免大目录触发 V8 字符串长度上限。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createGunzip, createGzip } from 'node:zlib';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';

const BLOCK = 256 * 1024;

// 全量是一个数组。增量是一个含 added / modified / deleted 三个数组的对象。
// 只在最外层数组的元素边界分批，字符串内转义字符及嵌套的演员、标签数组不参与分割。
export async function readCatalogFile(file, { delta = false, compressedHash } = {}) {
  if (delta) {
    const digest = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
    if (digest.digest('hex') !== compressedHash) throw new Error('增量包 SHA256 校验失败');
  }
  const decoder = new StringDecoder('utf8');
  const arrays = [];
  const digest = createHash('sha256');
  let header = '', pending = '', quoted = false, escaped = false, depth = 0;
  let array = null;
  function flush(end) {
    if (!array.length && end && !pending.trim()) return;
    if (!pending.trim()) throw new Error('目录数组尾部无效');
    const batch = JSON.parse('[' + pending + ']');
    for (const row of batch) array.push(row);
  }
  function parse(chunk) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') quoted = true;
      else if (!array && c === '[') {
        header += chunk.slice(start, i) + '[]';
        array = [];
        arrays.push(array);
        start = i + 1;
      } else if (array) {
        if (c === '{' || c === '[') depth++;
        else if (depth && (c === '}' || c === ']')) depth--;
        else if (!depth && (c === ']' || (c === ',' && pending.length + i - start >= BLOCK))) {
          pending += chunk.slice(start, i);
          flush(c === ']');
          pending = '';
          start = i + 1;
          if (c === ']') array = null;
        }
      }
    }
    if (array) pending += chunk.slice(start);
    else header += chunk.slice(start);
  }
  const input = fs.createReadStream(file);

  await pipeline(input, ...(file.endsWith('.gz') ? [createGunzip({ chunkSize: BLOCK })] : []),
    new Writable({ write(chunk, _, done) {
      try {
        if (!delta) digest.update(chunk);
        parse(decoder.write(chunk));
        done();
      } catch (err) { done(err); }
    } }));
  parse(decoder.end());
  if (array || quoted || depth) throw new Error('目录文件被截断');
  const hash = digest.digest('hex');

  const data = JSON.parse(header);
  if (!delta) {
    if (!Array.isArray(data) || arrays.length !== 1) throw new Error('目录不是单个数组');
    return { rows: arrays[0], hash };
  }
  const keys = Object.keys(data).filter(k => Array.isArray(data[k]));
  if (keys.length !== 3 || arrays.length !== keys.length || !['added','modified','deleted'].every(k => keys.includes(k))) {
    throw new Error('增量包缺少增删改数组');
  }
  keys.forEach((key, index) => { data[key] = arrays[index]; });
  return data;
}

function* arrayChunks(rows) {
  let buf = '[';
  let first = true;
  for (const row of rows) {
    buf += (first ? '' : ',') + JSON.stringify(row);
    first = false;
    if (buf.length >= BLOCK) {
      yield Buffer.from(buf);
      buf = '';
    }
  }
  yield Buffer.from(buf + ']');
}

function* encoded(data) {
  if (Array.isArray(data)) {
    yield* arrayChunks(data);
    return;
  }
  let sep = '{';
  for (const [key, value] of Object.entries(data)) {
    yield Buffer.from(sep + JSON.stringify(key) + ':');
    if (Array.isArray(value)) yield* arrayChunks(value);
    else yield Buffer.from(JSON.stringify(value));
    sep = ',';
  }
  yield Buffer.from('}');
}

export function hashRows(rows) {
  const digest = createHash('sha256');
  for (const block of arrayChunks(rows)) digest.update(block);
  return digest.digest('hex');
}

export async function writeCatalogFile(data, gz, plain = null, { exclusive = false, level = 9 } = {}) {
  const digest = createHash('sha256');
  let size = 0;
  const file = plain && fs.openSync(plain, 'w');
  function* chunks() {
    for (const block of encoded(data)) {
      size += block.length;
      digest.update(block);
      if (plain) fs.writeFileSync(file, block);
      yield block;
    }
  }
  try {
    await pipeline(Readable.from(chunks()), createGzip({ level }), fs.createWriteStream(gz, { flags: exclusive ? 'wx' : 'w' }));
  } finally {
    if (plain) fs.closeSync(file);
  }
  return { hash: digest.digest('hex'), size };
}
