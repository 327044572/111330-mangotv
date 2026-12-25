'use strict';

/**
 * 芒果TV MTV 转 MP4 的纯 Node 单元测试：不联网、不开窗口、不需要 ffmpeg。
 * 运行：node plugins/com.111330.mangotv/tests/convert_unit.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..');
const ROOT = path.join(PLUGIN, '..', '..');
const { validateManifest } = require(path.join(ROOT, 'src', 'pluginManifest'));
const manifest = require(path.join(PLUGIN, 'manifest.json'));
const convert = require(path.join(PLUGIN, 'lib', 'convert.js'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (detail !== undefined ? ` — ${detail}` : '')); }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name} — ${(e && e.message) || e}`);
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mgtv-unit-'));
const MP4_HEAD = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

function writeMp4(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([MP4_HEAD, Buffer.alloc(bytes || 2048)]));
}

(async () => {
  console.log('1) manifest');
  check('manifest 通过宿主校验', (() => {
    try {
      validateManifest(JSON.parse(JSON.stringify(manifest)));
      return true;
    } catch (e) {
      console.log('    ' + e.message);
      return false;
    }
  })());
  check('是独立插件', manifest.standalone === true);
  check('版本 >= 2.0.0', manifest.version >= '2.0.0', manifest.version);
  check('权限为空（本地转码不需要账号 / Cookie）',
    Array.isArray(manifest.permissions) && manifest.permissions.length === 0, JSON.stringify(manifest.permissions));
  check('描述里写了转 MP4', /转\s*MP4/i.test(manifest.description), manifest.description);

  console.log('\n2) 文件名判断');
  check('识别 .mtv', convert.isMediaName('a.mtv') && convert.isMediaName('A.MTV'));
  check('识别常见视频格式', ['.mp4', '.ts', '.mkv', '.flv', '.mov'].every((e) => convert.isMediaName('x' + e)));
  check('不认文本文件', !convert.isMediaName('a.txt') && !convert.isMediaName('a.mtv.txt'));
  check('双后缀 .mtv.mp4 也认', convert.isMediaName('a.mtv.mp4'));

  console.log('\n3) MP4 嗅探（不依赖 ffmpeg）');
  {
    const real = path.join(TMP, 'real.mtv');
    writeMp4(real, 4096);
    check('标准的 .mtv 被认成真 MP4', convert.isRealMp4(real) === true);
    check('小于 12 字节的不是 MP4', convert.isRealMp4(path.join(TMP, 'tiny.bin')) === false);
  }
  {
    const tiny = path.join(TMP, 'tiny.bin');
    fs.writeFileSync(tiny, Buffer.from('abc'));
    check('短文件直接拒绝', convert.isRealMp4(tiny) === false);
  }
  {
    // 注入读取函数：前 4 字节大端长度 0（分片流）→ 不是 MP4
    const real = path.join(TMP, 'real.mtv');
    const zeroHead = Buffer.from([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70]);
    check('长度字段为 0 的按非 MP4 处理', convert.isRealMp4(real, { readHead: () => zeroHead }) === false);
    // b[4..7] 不是 ftyp
    const bad = Buffer.from([0, 0, 0, 0x20, 0x6d, 0x6f, 0x6f, 0x76, 0, 0, 0, 0]);
    check('b[4..7] 不匹配就拒绝', convert.isRealMp4(real, { readHead: () => bad }) === false);
    // 长度离谱（大于文件但小于 4096）
    const huge = Buffer.from([0, 0, 0xf0, 0x00, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);
    check('box 长度离谱时拒绝', convert.isRealMp4(real, { readHead: () => huge }) === false);
  }

  console.log('\n4) 路径收集');
  {
    const dir = path.join(TMP, 'bundle');
    writeMp4(path.join(dir, 'ep01.mtv'), 2048);
    writeMp4(path.join(dir, 'ep02.mtv'), 2048);
    fs.writeFileSync(path.join(dir, 'note.txt'), 'x');
    writeMp4(path.join(dir, 'sub', 'ep03.mp4'), 2048);
    fs.mkdirSync(path.join(dir, 'sub', 'deeper'), { recursive: true });
    writeMp4(path.join(dir, 'sub', 'deeper', 'ep04.ts'), 2048);

    const r = convert.collect([dir]);
    check('递归找到 4 个视频', r.files.length === 4, r.files.map((f) => f.name).join(','));
    check('结果按路径排序', r.files[0].name === 'ep01.mtv', r.files[0].name);
    check('非视频文件进 skipped', convert.collect([path.join(dir, 'note.txt')]).skipped
      .some((s) => /note\.txt/.test(s.path) && /不是可转换/.test(s.reason)));
    check('不重复收集', convert.collect([dir, path.join(dir, 'ep01.mtv')]).files.length === 4);

    const missing = convert.collect([path.join(TMP, 'no-such-dir')]);
    check('不存在的路径给出原因', missing.files.length === 0 && /路径不存在/.test(missing.skipped[0].reason));

    const valid = convert.validateFiles([{ path: path.join(dir, 'ep01.mtv') }, path.join(dir, 'note.txt'), { path: path.join(dir, 'gone.mtv') }]);
    check('开始前只留真实存在的视频', valid.length === 1 && valid[0].name === 'ep01.mtv', JSON.stringify(valid));
  }

  console.log('\n5) 输出命名');
  check('去掉 .mtv 后缀', convert.safeBaseName('第1集.mtv') === '第1集', convert.safeBaseName('第1集.mtv'));
  check('去掉双后缀', convert.safeBaseName('第1集.mtv.mp4') === '第1集', convert.safeBaseName('第1集.mtv.mp4'));
  check('非法字符换成下划线', convert.safeBaseName('a:b*c?.mtv') === 'a_b_c_', convert.safeBaseName('a:b*c?.mtv'));
  {
    const dir = path.join(TMP, 'out');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'video.mp4'), 'x');
    check('重名加 _1', path.basename(convert.uniqueOutput(dir, 'video.mtv')) === 'video_1.mp4');
    const taken = new Set();
    const a = convert.uniqueOutput(dir, 'batch.mtv', taken);
    const b = convert.uniqueOutput(dir, 'batch.mtv', taken);
    check('同一批内不撞名', path.basename(a) === 'batch.mp4' && path.basename(b) === 'batch_1.mp4', `${a} / ${b}`);
  }

  console.log('\n6) ffmpeg 参数');
  check('无损封装参数和脚本一致',
    JSON.stringify(convert.copyArgs('in.mtv', 'out.mp4')) === JSON.stringify(
      ['-i', 'in.mtv', '-c', 'copy', '-map', '0', '-movflags', '+faststart', '-f', 'mp4', 'out.mp4']));
  check('重编码默认 crf 18 / medium / aac 192k',
    JSON.stringify(convert.encodeArgs('in.mtv', 'out.mp4')) === JSON.stringify(
      ['-i', 'in.mtv', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4', 'out.mp4']));
  check('非法模式回落到 auto', convert.normalizeMode('x') === 'auto' && convert.normalizeMode('copy') === 'copy');

  console.log('\n7) 复制进度 / 取消');
  await checkAsync('复制文件并上报进度', async () => {
    const src = path.join(TMP, 'copy-src.mtv');
    writeMp4(src, 200000);
    const dst = path.join(TMP, 'copy-dst.mp4');
    let calls = 0;
    await convert.copyFileWithProgress(src, dst, { onProgress: () => { calls++; } });
    assert.strictEqual(fs.statSync(dst).size, fs.statSync(src).size);
    assert.ok(calls >= 1, '没有进度回调');
  });
  await checkAsync('预取消的复制不留下半个文件', async () => {
    const src = path.join(TMP, 'copy-src.mtv');
    const dst = path.join(TMP, 'copy-cancel.mp4');
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(convert.copyFileWithProgress(src, dst, { signal: ctl.signal }),
      (e) => e && e.code === 'ABORTED');
    assert.ok(!fs.existsSync(dst));
  });

  console.log('\n8) 加密版 .mtv：任务里标出需要老版客户端');
  const badDir = path.join(TMP, 'enc');
  const badMtv = path.join(badDir, '加密版.mtv');
  const badFlv = path.join(badDir, '坏文件.flv');
  const outDirForTest = path.join(TMP, 'out-enc');
  fs.mkdirSync(badDir, { recursive: true });
  fs.mkdirSync(outDirForTest, { recursive: true });
  fs.writeFileSync(badMtv, Buffer.alloc(64, 0x37));
  fs.writeFileSync(badFlv, Buffer.alloc(64, 0x37));

  // 模拟 ffmpeg 读不了（不是标准 MP4 的文件会先探测再封装 / 重编码）
  const fakeApp = {
    settings: { get: () => '' },
    downloadDir: () => outDirForTest,
    requireTools: () => {},
    media: {
      probe: async () => ({ duration: 10 }),
      ffmpeg: async () => { throw new Error('Invalid data found when processing input'); }
    }
  };
  const fakeJob = { signal: new AbortController().signal, throwIfCanceled: () => {}, update: () => {} };

  await checkAsync('加密版 .mtv 全部失败 → NEEDS_OLD_CLIENT 并提到老版客户端', async () => {
    await assert.rejects(
      convert.run(fakeApp, fakeJob, { files: [{ path: badMtv, name: '加密版.mtv' }], outDir: outDirForTest, mode: 'auto' }),
      (e) => e && e.code === 'NEEDS_OLD_CLIENT' && /老版客户端/.test(e.message)
    );
  });
  await checkAsync('普通格式失败不标老版客户端', async () => {
    await assert.rejects(
      convert.run(fakeApp, fakeJob, { files: [{ path: badFlv, name: '坏文件.flv' }], outDir: outDirForTest, mode: 'auto' }),
      (e) => e && e.code === 'INVALID' && !/老版客户端/.test(e.message)
    );
  });
  await checkAsync('「仅无损封装」失败时先建议换自动模式', async () => {
    await assert.rejects(
      convert.run(fakeApp, fakeJob, { files: [{ path: badMtv, name: '加密版.mtv' }], outDir: outDirForTest, mode: 'copy' }),
      (e) => e && e.code === 'INVALID' && /自动/.test(e.message) && !/老版客户端/.test(e.message)
    );
  });
  await checkAsync('部分成功时结果里带 needsOldClient 和文件名', async () => {
    const good = path.join(badDir, '正常.mtv');
    writeMp4(good, 200000);
    const r = await convert.run(fakeApp, fakeJob, {
      files: [{ path: good, name: '正常.mtv' }, { path: badMtv, name: '加密版.mtv' }],
      outDir: outDirForTest,
      mode: 'auto'
    });
    assert.strictEqual(r.okCount, 1);
    assert.strictEqual(r.failCount, 1);
    assert.strictEqual(r.needsOldClient, true);
    assert.ok(r.failed.some((f) => f.needsOldClient && f.name === '加密版.mtv'), JSON.stringify(r.failed));
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.log('\n✗ 测试脚本异常: ' + ((e && e.stack) || e));
  process.exit(1);
});
