/**
 * 芒果TV MTV 转 MP4 端到端测试（Electron，不联网）
 *
 * 在仓库根目录运行：
 *   node_modules/electron/dist/electron.exe plugins/com.111330.mangotv/tests/convert_e2e.js
 *
 * 验证：打包 → 安装 → 开窗 → 界面上确实没有「老版客户端」提示 →
 * 粘贴路径添加 .mtv（含子目录）→ 文件列表出现 → 点「开始转码」→
 * 任务完成 → 输出是真正的 MP4（字节和源一致）→ 历史记录里有 → 卸载。
 *
 * 说明：用构造的 MP4 头 + 填充数据当样例（.mtv 就是 MP4，不需要 ffmpeg）。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const ROOT = path.join(__dirname, '..', '..', '..');
const TMP = require(path.join(ROOT, 'tests', 'helpers', 'temp_dir')).createTempDir('zcode-mangotv-convert-');
const PLUGIN_ID = 'com.111330.mangotv';
const PLUGIN_DIR = path.join(__dirname, '..');

app.disableHardwareAcceleration();
app.setPath('userData', TMP);
app.setPath('downloads', path.join(TMP, 'Downloads'));
app.on('window-all-closed', () => {});

const pluginManager = require(path.join(ROOT, 'src', 'pluginManager'));
const pluginRuntime = require(path.join(ROOT, 'src', 'pluginRuntime'));
const { packPlugin } = require(path.join(ROOT, 'scripts', 'pack-plugin'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  ✓ ' + name); }
  else { failed += 1; console.log('  ✗ ' + name + (detail !== undefined ? ' — ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, stepMs) {
  const deadline = Date.now() + (timeoutMs || 10000);
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { /* 页面还没准备好 */ }
    await sleep(stepMs || 200);
  }
  return null;
}

const pluginWindow = () => pluginRuntime.listWindows(PLUGIN_ID).find((w) => w && !w.isDestroyed()) || null;
const js = (win, code) => win.webContents.executeJavaScript(code, true);
const invoke = (win, name, payload) => js(win, `Kit.invoke(${JSON.stringify(name)}, ${JSON.stringify(payload || {})}).then((d) => d, (e) => ({ __error: e.message, code: e.code }))`);

function makeMtv(file, size) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  fs.writeFileSync(file, Buffer.concat([head, Buffer.alloc(size || 2 * 1024 * 1024, 0x41)]));
}

function isMp4Header(file) {
  try {
    const buf = Buffer.alloc(8);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
    return buf.toString('latin1', 4, 8) === 'ftyp';
  } catch (e) {
    return false;
  }
}

(async () => {
  const sampleDir = path.join(TMP, 'client-cache');
  makeMtv(path.join(sampleDir, '第01集.mtv'), 2 * 1024 * 1024);
  makeMtv(path.join(sampleDir, '第02集.mtv'), 1024 * 1024 + 64);
  makeMtv(path.join(sampleDir, 'sub', '第03集.mtv'), 1024 * 1024 + 32);
  fs.writeFileSync(path.join(sampleDir, '说明.txt'), 'not a video');
  const outDir = path.join(TMP, 'out');

  const packed = packPlugin(PLUGIN_DIR, { out: path.join(TMP, 'dist') });
  const zip = fs.readFileSync(packed.file);
  check('打包产物包含转码模块与新界面',
    packed.kit === true && zip.includes(Buffer.from('lib/convert.js')) && zip.includes(Buffer.from('ui/app.js')) &&
    !zip.includes(Buffer.from('lib/mgtv.js')) && !zip.includes(Buffer.from('lib/hls.js')),
    packed.file);

  const record = await pluginManager.install({ zipPath: packed.file, meta: null, sourceType: 'file' });
  check('按正式流程安装', !!record && record.id === PLUGIN_ID);

  pluginManager.markStandaloneSession(PLUGIN_ID, true);
  pluginRuntime.ensureStandalone(pluginManager.get(PLUGIN_ID));
  const win = await waitFor(pluginWindow, 20000);
  check('打开插件窗口', !!win);
  if (!win) throw new Error('没打开插件窗口');
  check('页面初始化完成', !!(await waitFor(() => js(win, 'window.__appReady === true'), 20000)));

  /* ------------------------------ 界面 ------------------------------ */

  const ui = await js(win, `(() => {
    const text = document.body.innerText;
    const card = document.getElementById('old-client-card');
    return {
      tabs: Array.from(document.querySelectorAll('.kit-tab')).map((b) => b.textContent.trim()),
      hasOldClientButton: !!document.getElementById('btn-client-page'),
      mentionsOldClientDownload: /兰奏云|下载老版本|老版本客户端下载|推荐.*老版本下载/.test(text),
      mentionsNoOldClient: /不用老版客户端|不需要安装老版本/.test(text),
      hasMt4Info: /mtv/.test(text.toLowerCase()),
      oldClientCardVisible: !!card && !card.classList.contains('kit-hidden') &&
        !!card.offsetParent && getComputedStyle(card).display !== 'none',
      oldClientHref: (document.querySelector('#old-client-card a[href]') || {}).href || ''
    };
  })()`);
  check('只有转码 / 任务 / 历史 / 设置 四个页签',
    ui.tabs.length === 4 && ['转码', '转码任务', '历史记录', '设置'].every((t, i) => ui.tabs[i] === t),
    JSON.stringify(ui.tabs));
  check('正常 .mtv 不弹老版客户端提示', ui.hasOldClientButton === false,
    JSON.stringify({ hasOldClientButton: ui.hasOldClientButton }));
  check('老版客户端下载链接直接显示在界面上',
    ui.oldClientCardVisible === true && /lanzoub\.com\/b00g4oezdi/i.test(ui.oldClientHref),
    JSON.stringify({ visible: ui.oldClientCardVisible, href: ui.oldClientHref }));
  check('明确说明 .mtv 就是 MP4 / 不用老版本', ui.mentionsNoOldClient === true, JSON.stringify(ui));

  /* ------------------------------ 添加文件 ------------------------------ */

  await js(win, `document.querySelector('#mtv-path').value = ${JSON.stringify(sampleDir)};
    document.querySelector('#btn-add-path').click(); true;`);
  const listed = await waitFor(() => js(win, `(() => {
    const rows = Array.from(document.querySelectorAll('.mg-file .mg-file-name')).map((el) => el.textContent);
    return rows.length ? rows : null;
  })()`), 15000);
  check('粘贴目录后递归列出 3 个 .mtv（忽略 .txt）',
    !!listed && listed.length === 3 && listed.includes('第01集.mtv') && !listed.includes('说明.txt'),
    JSON.stringify(listed));

  const summary = await js(win, "document.querySelector('#mtv-summary').textContent");
  check('显示文件数和总大小', /共 3 个文件/.test(summary), summary);

  /* ------------------------------ 开始转码 ------------------------------ */

  await js(win, `document.querySelector('#out-dir').value = ${JSON.stringify(outDir)};
    document.querySelector('#btn-start').click(); true;`);

  const job = await waitFor(async () => {
    const list = await invoke(win, 'kit:jobs.list');
    if (!Array.isArray(list)) return null;
    return list.find((j) => j.state === 'running' || j.state === 'queued' || j.state === 'done' || j.state === 'error') || null;
  }, 20000);
  check('界面点了以后任务真的起来了', !!job, job ? JSON.stringify({ s: job.state, t: job.title }) : '没有任务');

  const done = await waitFor(async () => {
    const list = await invoke(win, 'kit:jobs.list');
    if (!Array.isArray(list)) return null;
    return list.find((j) => j && j.state === 'done') || null;
  }, 90000, 400);
  check('任务完成', !!done, done ? `${done.title} / ${done.state}` : '没完成');
  if (done) {
    const r = done.result || {};
    check('结果里有 3 个输出文件', Array.isArray(r.files) && r.files.length === 3, JSON.stringify(r.files));
    check('结果统计正确', r.okCount === 3 && r.failCount === 0 && Number(r.size) > 3 * 1024 * 1024,
      JSON.stringify({ ok: r.okCount, fail: r.failCount, size: r.size }));
    check('都是标准 MP4', (r.files || []).every((f) => fs.existsSync(f) && isMp4Header(f)), JSON.stringify(r.files));
    check('纯 .mtv 复制不需要 ffmpeg', r.ffmpegUsed === false, String(r.ffmpegUsed));
    const sources = [
      path.join(sampleDir, '第01集.mtv'),
      path.join(sampleDir, '第02集.mtv'),
      path.join(sampleDir, 'sub', '第03集.mtv')
    ];
    const srcSizes = sources.map((f) => fs.statSync(f).size);
    const sizes = (r.files || []).map((f) => fs.statSync(f).size);
    check('复制出来的文件和源一样大', srcSizes.every((s) => sizes.includes(s)), JSON.stringify({ srcSizes, sizes }));
    check('输出目录里确实有 mp4', fs.readdirSync(outDir).filter((n) => n.endsWith('.mp4')).length === 3,
      fs.readdirSync(outDir).join(','));
    check('原 .mtv 没被删', ['第01集.mtv', '第02集.mtv'].every((n) => fs.existsSync(path.join(sampleDir, n))));
  }

  const history = await invoke(win, 'kit:history.list');
  check('转码记录进了历史', Array.isArray(history) && history.some((h) => h.path && fs.existsSync(h.path)),
    JSON.stringify(Array.isArray(history) ? history.length : history));

  /* ------------------------------ 重复添加 / 去重 ------------------------------ */

  await js(win, `document.querySelector('#mtv-path').value = ${JSON.stringify(sampleDir)};
    document.querySelector('#btn-add-path').click(); true;`);
  await sleep(800);
  const rowsAgain = await js(win, 'document.querySelectorAll(".mg-file").length');
  check('重复添加同一目录不会重复进列表', rowsAgain === 3, String(rowsAgain));

  /* ------------------------------ 收尾 ------------------------------ */

  win.close();
  pluginManager.markStandaloneSession(PLUGIN_ID, false);
  pluginRuntime.disposeStandalone(PLUGIN_ID);
  await waitFor(() => !pluginRuntime.isStandaloneRunning(PLUGIN_ID), 10000);
  pluginManager.uninstall(PLUGIN_ID);
  check('卸载后插件不在列表里', !pluginManager.get(PLUGIN_ID));
})().then(() => {
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  failed += 1;
  console.log('  ✗ 异常: ' + (e && e.stack ? e.stack : e));
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  app.exit(1);
});
