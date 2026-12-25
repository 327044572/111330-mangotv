'use strict';

/**
 * 芒果TV MTV 转 MP4 —— 主进程。
 *
 * 只做本地转码：把芒果TV 客户端已经下载到本机的 .mtv（其实就是改了扩展名的 MP4）
 * 转成通用 .mp4。不解析网页、不下载视频、不需要老版客户端或解密器。
 */

const { createApp } = require('./kit/main/app');
const { userError } = require('./kit/main/util');
const convert = require('./lib/convert');

module.exports = createApp({
  title: '芒果TV MTV 转 MP4',
  page: 'ui/index.html',
  width: 1060,
  height: 800,
  minWidth: 920,
  minHeight: 640,
  // 转码要用 ffmpeg（组件市场里装一次，所有插件共用）；纯 .mtv 复制不需要
  tools: ['ffmpeg'],
  settings: {
    outputDir: '',
    transcodeMode: 'auto'
  },
  setup(app) {
    // ---------------- 转码 ----------------

    app.handle('transcode.status', () => ({
      tools: app.toolStatus(),
      mode: convert.normalizeMode(app.settings.get('transcodeMode')),
      outDir: String(app.settings.get('outputDir') || '') || app.downloadDir(),
      defaultDir: app.downloadDir()
    }));

    // 文件 / 目录展开成视频列表（选择框由页面先调 kit:pick.*，这里只做校验和展开）
    app.handle('transcode.add', (payload) => convert.collect((payload || {}).paths));

    app.handle('transcode.choose', async (payload) => {
      const o = payload || {};
      const dir = await app.pickDir({
        title: '选择芒果TV 缓存所在目录（客户端下载的片子一般在这里）',
        defaultPath: o.defaultPath || app.downloadDir()
      });
      if (!dir) return { canceled: true };
      return Object.assign({ canceled: false, dir }, convert.collect([dir]));
    });

    app.handle('transcode.start', async (payload) => {
      const p = payload || {};
      const files = convert.validateFiles(p.files);
      if (!files.length) throw userError('先添加要转换的 .mtv 文件');

      const mode = convert.normalizeMode(p.mode);
      const outDir = String(p.outDir || '').trim()
        || String(app.settings.get('outputDir') || '')
        || app.downloadDir();

      // 记住这次的选择，下次打开界面不用重选
      await app.applySettings({ transcodeMode: mode });

      return app.jobs.start({
        title: `${files.length} 个文件转 MP4`,
        kind: 'video',
        source: '芒果TV MTV',
        meta: {
          key: `mgtv-mtv-${files.map((f) => f.name).join('|').slice(0, 160)}`,
          mode,
          outDir
        }
      }, async (job) => convert.run(app, job, {
        files,
        outDir,
        mode
      }));
    });
  }
});
