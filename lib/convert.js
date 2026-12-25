/**
 * 芒果TV 「.mtv」→ MP4 本地转码。
 *
 * 链路（和「腾讯优酷爱奇艺转码\转码逻辑\04-搜狐IFOX与芒果MTV\ifox_mtv2mp4.ps1」一致）：
 *
 *   1. 二进制嗅探前 12 字节：b[4..7] == 'ftyp'（大端 box 长度）→ 文件本身就是标准 MP4。
 *      芒果客户端只是把扩展名改成了 .mtv，所以直接复制成 .mp4 就行（原文件保留）。
 *   2. 嗅探没命中 / 用户选了「强制重编码」→ ffmpeg：先 -c copy 无损换封装，
 *      失败再 libx264 + AAC 重编码。
 *
 * 芒果的 .mtv 正常情况下不需要老版客户端（没有解密器要配）；
 * 只有新客户端的加密版 / 没下载完整的 .mtv 连重编码都读不了时，才提示换老版客户端重新下载，
 * 这时任务结果里带 needsOldClient，界面会把「下载老版客户端」的链接显示出来。
 *
 * 用到的底座 API：app.media.probe / app.media.ffmpeg（ffmpeg 由组件市场或系统 PATH 提供）。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { userError, abortError } = require('../kit/main/util');

// .mtv 是主角；顺带支持常见视频格式，用户把手里的 mp4/ts 一起丢进来也能转
const MEDIA_EXTS = ['.mtv', '.mp4', '.m4v', '.mkv', '.ts', '.flv', '.mov', '.avi', '.wmv', '.webm', '.m2ts', '.mpg', '.mpeg'];
const MODES = ['auto', 'copy', 'reencode'];
const MODE_LABELS = {
  auto: '自动（能直通就直通，否则无损封装，失败再重编码）',
  copy: '仅无损封装（最快，画质不变）',
  reencode: '强制重编码（兼容性最好，较慢）'
};

const MAX_FILES = 200;
const MAX_SCAN_ENTRIES = 3000;
const MIN_OUTPUT_BYTES = 1024;
const DEFAULT_CRF = 18;
const DEFAULT_PRESET = 'medium';

// ---------------------------------------------------------------- 判断

function isMediaName(name) {
  const text = String(name || '');
  return MEDIA_EXTS.includes(path.extname(text).toLowerCase());
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch (e) {
    return 0;
  }
}

function fileInfo(file) {
  const stat = fs.statSync(file);
  return { path: path.resolve(file), name: path.basename(file), size: stat.size };
}

function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = Math.max(12, Number(bytes) || 64);
    const buf = Buffer.alloc(size);
    const read = fs.readSync(fd, buf, 0, size, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 是不是真正的 MP4（ISO BMFF）。
 *
 * 坑点（和 ifox_mtv2mp4.ps1 里记录的一样）：
 *   - b[4..7] 才是 'ftyp'，不是 b[4..11] 的 'ftypisom'；
 *   - box 长度是大端；
 *   - 以 4 字节 0 长度开头的分片流按「不是 MP4」处理。
 *
 * @param {string} file
 * @param {{readHead?:Function}} [options] 测试时可注入读取函数
 */
function isRealMp4(file, options) {
  const read = (options && options.readHead) || readHead;
  let head;
  let total = 0;
  try {
    total = fileSize(String(file));
    head = read(String(file), 64);
  } catch (e) {
    return false;
  }
  if (!head || head.length < 12 || total < 12) return false;
  if (head.toString('latin1', 4, 8) !== 'ftyp') return false;
  const boxSize = head.readUInt32BE(0);
  if (boxSize < 16) return false;
  // 长度不可能超过文件本身（4 字节 0 长度 / 半个文件那种直接拒绝）
  if (boxSize > total) return false;
  return true;
}

// ---------------------------------------------------------------- 输入

/**
 * 把用户选的文件/目录展开成可转换的视频列表。
 * 目录递归查找，最多 200 个文件 / 3000 个目录项。
 * @returns {{files: Array<{path,name,size}>, skipped: Array<{path,reason}>, capped: boolean}}
 */
function collect(inputs) {
  const list = Array.isArray(inputs) ? inputs : (inputs ? [inputs] : []);
  const files = [];
  const skipped = [];
  const seen = new Set();
  const push = (file) => {
    const resolved = path.resolve(file);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    if (!isMediaName(resolved)) {
      skipped.push({ path: resolved, reason: '不是可转换的视频文件（支持 .mtv 等常见格式）' });
      return;
    }
    try {
      files.push(fileInfo(resolved));
    } catch (e) {
      skipped.push({ path: resolved, reason: '文件读不到（可能已被删除）' });
    }
  };

  for (const input of list) {
    const target = String(input || '').trim();
    if (!target) continue;
    if (isFile(target)) {
      push(target);
      continue;
    }
    if (!isDir(target)) {
      skipped.push({ path: target, reason: '路径不存在' });
      continue;
    }
    const queue = [path.resolve(target)];
    let seenEntries = 0;
    while (queue.length && files.length < MAX_FILES && seenEntries < MAX_SCAN_ENTRIES) {
      const dir = queue.shift();
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        skipped.push({ path: dir, reason: '目录读不到' });
        continue;
      }
      for (const entry of entries) {
        seenEntries++;
        if (seenEntries >= MAX_SCAN_ENTRIES) break;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          queue.push(full);
        } else if (entry.isFile() && isMediaName(entry.name)) {
          push(full);
        }
      }
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
  return { files, skipped: skipped.slice(0, 100), capped: files.length >= MAX_FILES };
}

/** 开始转码前再核对一遍：只收视频、必须还在 */
function validateFiles(files) {
  const out = [];
  for (const item of Array.isArray(files) ? files : []) {
    const p = String((item && item.path) || item || '').trim();
    if (!p || !isMediaName(p) || !isFile(p)) continue;
    try {
      out.push(fileInfo(p));
    } catch (e) { /* 读不到就跳过 */ }
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

// ---------------------------------------------------------------- 输出

function normalizeMode(mode) {
  const value = String(mode || '').trim();
  return MODES.includes(value) ? value : 'auto';
}

/** 文件名去掉扩展名和残留的 .mtv / .ifox 双后缀，再清掉不允许的字符 */
function safeBaseName(name) {
  const raw = String(name || 'video');
  const baseName = raw.split(/[\\/]/).pop() || 'video';
  const ext = path.extname(baseName);
  let base = baseName.slice(0, baseName.length - ext.length);
  base = base.replace(/\.(mtv|ifox)$/i, '');
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 120);
  return base || 'video';
}

/**
 * 重名自动 _1 / _2 …（不覆盖已有文件）。
 * @param {Set<string>} [taken] 同一批里已经预定的输出路径
 */
function uniqueOutput(dir, baseName, taken) {
  const base = safeBaseName(baseName);
  const reserved = taken instanceof Set ? taken : new Set();
  const exists = (p) => fs.existsSync(p) || reserved.has(p.toLowerCase()) || reserved.has(p);
  let candidate = path.join(dir, `${base}.mp4`);
  if (!exists(candidate)) {
    reserved.add(candidate);
    return candidate;
  }
  for (let i = 1; i < 1000; i++) {
    candidate = path.join(dir, `${base}_${i}.mp4`);
    if (!exists(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
  candidate = path.join(dir, `${base}_${Date.now()}.mp4`);
  reserved.add(candidate);
  return candidate;
}

/** 无损封装（和脚本的 CopyArgs 一致；-y 等公共参数由底座加） */
function copyArgs(input, output) {
  return ['-i', String(input), '-c', 'copy', '-map', '0', '-movflags', '+faststart', '-f', 'mp4', String(output)];
}

/** 重编码：H.264 8bit + AAC，最大兼容性 */
function encodeArgs(input, output, options) {
  const o = options || {};
  const crf = Number(o.crf) || DEFAULT_CRF;
  const preset = String(o.preset || DEFAULT_PRESET);
  return ['-i', String(input),
    '-c:v', 'libx264', '-preset', preset, '-crf', String(crf),
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-f', 'mp4', String(output)];
}

function removeQuiet(file) {
  try { fs.rmSync(file, { force: true }); } catch (e) { /* ignore */ }
}

function isAbort(err) {
  return !!err && (err.code === 'ABORTED' || err.name === 'AbortError');
}

function reasonOf(err) {
  const message = String((err && err.message) || err || '未知错误');
  return message.split(/\r?\n/)[0].slice(0, 300);
}

function isMtvFile(file) {
  return path.extname(String(file || '')).toLowerCase() === '.mtv';
}

/**
 * 生成单个文件的失败错误。
 * 只有 .mtv 连重编码都读不了时才标 NEEDS_OLD_CLIENT：界面据此显示「下载老版客户端」。
 */
function failError(message, needsOldClient) {
  const err = userError(message);
  if (needsOldClient) err.code = 'NEEDS_OLD_CLIENT';
  return err;
}

/**
 * 纯复制文件（.mtv 本身就是 MP4 时用），边复制边报进度，可取消。
 * 失败/取消会删掉写了一半的目标文件。
 */
function copyFileWithProgress(src, dst, options) {
  const o = options || {};
  return new Promise((resolve, reject) => {
    const total = fileSize(src);
    let done = 0;
    let settled = false;
    const rs = fs.createReadStream(src);
    const ws = fs.createWriteStream(dst);

    // 取消 / 出错时删掉半个文件。必须等写流彻底关闭再删：
    // 流还没打开时先删，随后流又把空文件建出来，会留下垃圾文件。
    const removeOutput = (err) => {
      let removed = false;
      const remove = () => {
        if (removed) return;
        removed = true;
        fs.rm(dst, { force: true }, () => reject(err));
      };
      if (ws.closed) return remove();
      ws.once('close', remove);
      // 兜底：极少数情况下 close 不来，也要把文件清掉
      setTimeout(remove, 1000);
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (o.signal) o.signal.removeEventListener('abort', onAbort);
      if (err) {
        try { rs.destroy(); } catch (e) { /* ignore */ }
        try { ws.destroy(); } catch (e) { /* ignore */ }
        removeOutput(err);
      } else {
        resolve(dst);
      }
    };
    const onAbort = () => finish(abortError());
    if (o.signal) {
      if (o.signal.aborted) {
        finish(abortError());
        return;
      }
      o.signal.addEventListener('abort', onAbort, { once: true });
    }

    rs.on('data', (chunk) => {
      done += chunk.length;
      if (o.onProgress) {
        try { o.onProgress(total ? Math.min(1, done / total) : null, done, total); } catch (e) { /* ignore */ }
      }
    });
    rs.on('error', (err) => finish(err));
    ws.on('error', (err) => finish(err));
    ws.on('finish', () => finish(null));
    rs.pipe(ws);
  });
}

// ---------------------------------------------------------------- 单文件

/**
 * 转一个文件。返回 { output, source, name, size, modeUsed }。
 * 失败抛 userError；取消抛 ABORTED。
 */
async function convertOne(app, job, item, options) {
  const o = options || {};
  const report = typeof o.onStage === 'function' ? o.onStage : () => {};
  const outDir = o.outDir;
  const output = uniqueOutput(outDir, item.name, o.taken);
  const realMp4 = isRealMp4(item.path);
  const mtv = isMtvFile(item.path);

  // 1. 真 MP4 + 不是强制重编码 → 纯复制（.mtv 等价于改后缀，秒完成）
  if (realMp4 && o.mode !== 'reencode') {
    report(0.05, '直接复制（文件本身就是 MP4）');
    await copyFileWithProgress(item.path, output, {
      signal: job.signal,
      onProgress: (fraction, done, total) => {
        const pct = fraction === null ? '' : `${Math.floor(fraction * 100)}%`;
        report(0.05 + (fraction === null ? 0.5 : fraction * 0.9),
          `复制中 ${pct}${total ? ` · ${done}/${total} 字节` : ''}`.trim());
      }
    });
    if (fileSize(output) <= MIN_OUTPUT_BYTES) {
      removeQuiet(output);
      throw userError('复制出来的文件是空的，源文件可能损坏了');
    }
    report(1, '完成');
    return { output, source: item.path, name: item.name, size: fileSize(output), modeUsed: 'copy-file', realMp4: true };
  }

  // 2. ffmpeg：先探测时长（只为了进度，探测失败也继续试）
  let duration = 0;
  try {
    const info = await app.media.probe(item.path, { signal: job.signal });
    duration = Number(info && info.duration) || 0;
  } catch (err) {
    if (isAbort(err)) throw err;
    duration = 0;
  }

  const attempts = [];
  if (o.mode === 'copy') {
    attempts.push({ name: '无损封装', kind: 'copy', args: copyArgs(item.path, output) });
  } else if (o.mode === 'reencode') {
    attempts.push({ name: '重编码', kind: 'reencode', args: encodeArgs(item.path, output, o) });
  } else {
    attempts.push({ name: '无损封装', kind: 'copy', args: copyArgs(item.path, output) });
    attempts.push({ name: '重编码', kind: 'reencode', args: encodeArgs(item.path, output, o) });
  }

  let lastError = null;
  for (const attempt of attempts) {
    job.throwIfCanceled();
    report(0.15, attempt.kind === 'reencode' ? '正在重编码（比封装慢，等一会）' : '正在无损封装');
    try {
      await app.media.ffmpeg(attempt.args, {
        duration,
        signal: job.signal,
        onProgress: ({ percent }) => {
          const known = percent !== null && percent !== undefined;
          const fraction = known ? 0.15 + (percent / 100) * 0.83 : 0.5;
          report(fraction, `${attempt.name}${known ? ` ${Math.floor(percent)}%` : ''}`);
        }
      });
      if (fileSize(output) <= MIN_OUTPUT_BYTES) throw new Error('产物是 0 字节');
      report(1, '完成');
      return {
        output,
        source: item.path,
        name: item.name,
        size: fileSize(output),
        modeUsed: attempt.kind,
        realMp4
      };
    } catch (err) {
      if (isAbort(err)) throw err;
      lastError = err;
      removeQuiet(output);
      if (attempt.kind === 'copy' && attempts.length > 1) {
        report(0.15, '无损封装失败，改用重编码');
        continue;
      }
      if (mtv && o.mode === 'copy') {
        // 选了「仅无损封装」失败：多半不是标准 MP4，自动模式还能重编码试试
        throw failError(`转码失败：${reasonOf(err)}。这个 .mtv 可能不是标准 MP4，把模式换成「自动」再转一次`, false);
      }
      if (mtv) {
        throw failError(
          `转码失败：${reasonOf(err)}。这个 .mtv 连重编码都读不了，可能是新客户端的加密版，或者没下载完整、分片还没合并；换老版客户端重新下载再转（转码页有「下载老版客户端」链接）`,
          true
        );
      }
      throw failError(`转码失败：${reasonOf(err)}`, false);
    }
  }

  throw failError(`转码失败：${reasonOf(lastError)}`, mtv && o.mode !== 'copy');
}

// ---------------------------------------------------------------- 一批

/**
 * 跑一批文件（作为一个任务）。返回任务结果；中途取消抛 ABORTED。
 * @param {object} payload { files, outDir, mode, crf, preset }
 */
async function run(app, job, payload) {
  const p = payload || {};
  const files = validateFiles(p.files);
  if (!files.length) throw userError('先添加要转换的 .mtv 文件');

  const mode = normalizeMode(p.mode);
  const outDir = String(p.outDir || '').trim() || String(app.settings.get('outputDir') || '') || app.downloadDir();
  fs.mkdirSync(outDir, { recursive: true });

  // 只有「确实要重编码 / 嗅探不是 MP4」时才需要 ffmpeg；纯 .mtv 复制不需要
  const needsFfmpeg = mode === 'reencode' || files.some((f) => !isRealMp4(f.path));
  if (needsFfmpeg) app.requireTools(['ffmpeg']);

  const total = files.length;
  const outputs = [];
  const failed = [];
  const taken = new Set();

  job.update({
    percent: 0,
    text: `准备转换 ${total} 个文件${needsFfmpeg ? '' : '（都是标准 MP4，直接复制）'}`
  });

  for (let i = 0; i < total; i++) {
    job.throwIfCanceled();
    const item = files[i];
    const span = 1 / total;
    const base = i * span;
    const onStage = (fraction, text) => {
      job.update({
        percent: Math.min(99.9, (base + Math.max(0, Math.min(1, fraction)) * span) * 100),
        text: `${i + 1}/${total} · ${item.name} · ${text}`
      });
    };

    job.update({ percent: (i / total) * 100, text: `${i + 1}/${total} · ${item.name} · 开始` });

    try {
      const result = await convertOne(app, job, item, {
        outDir,
        mode,
        crf: Number(p.crf) || DEFAULT_CRF,
        preset: String(p.preset || DEFAULT_PRESET),
        taken,
        onStage
      });
      outputs.push(result.output);
    } catch (err) {
      if (isAbort(err)) throw err;
      failed.push({
        path: item.path,
        name: item.name,
        error: reasonOf(err),
        needsOldClient: err.code === 'NEEDS_OLD_CLIENT'
      });
      job.update({
        percent: ((i + 1) / total) * 100,
        text: `${i + 1}/${total} · ${item.name} · 失败：${reasonOf(err)}`
      });
    }
  }

  const needsOldClient = failed.some((f) => f.needsOldClient);
  if (!outputs.length) {
    const first = failed[0];
    const err = failError(first
      ? `没有转出任何文件。第一个失败：${first.name} —— ${first.error}`
      : '没有转出任何文件', needsOldClient);
    throw err;
  }

  const size = outputs.reduce((sum, file) => sum + fileSize(file), 0);
  return {
    path: outDir,
    dir: outDir,
    files: outputs,
    size,
    total,
    okCount: outputs.length,
    failCount: failed.length,
    failed: failed.slice(0, 20),
    needsOldClient,
    mode,
    modeLabel: MODE_LABELS[mode],
    ffmpegUsed: needsFfmpeg
  };
}

module.exports = {
  MEDIA_EXTS,
  MODES,
  MODE_LABELS,
  MAX_FILES,
  MIN_OUTPUT_BYTES,
  isMediaName,
  isRealMp4,
  collect,
  validateFiles,
  normalizeMode,
  safeBaseName,
  uniqueOutput,
  copyArgs,
  encodeArgs,
  copyFileWithProgress,
  convertOne,
  run
};
