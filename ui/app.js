(async () => {
  await Kit.init();

  const $ = (sel) => document.querySelector(sel);
  const state = {
    files: [],
    status: null,
    modeReady: false,
    jobs: null,
    history: null
  };
  let showView = () => {};

  // ---------------- ffmpeg 状态 ----------------

  function applyFfmpeg(tools) {
    const chip = $('#ffmpeg-state');
    if (!chip) return;
    const found = (tools || []).find((t) => t.name === 'ffmpeg');
    const ready = !!(found && found.ready);
    chip.textContent = ready ? 'ffmpeg 已就绪' : 'ffmpeg 未安装';
    chip.classList.toggle('mg-badge-ok', ready);
    chip.classList.toggle('mg-badge-warn', !ready);
    chip.title = ready ? (found.path || '') : '普通 .mtv 复制不需要；遇到特殊文件再来设置页安装';
    const hint = $('#start-hint');
    if (hint) {
      hint.textContent = ready
        ? '普通 .mtv 直接复制，不需要 ffmpeg；特殊文件也能自动封装 / 重编码。'
        : 'ffmpeg 没装：普通 .mtv 照样能转；要封装或重编码的文件会提示安装。';
    }
  }

  async function refreshStatus() {
    const s = await Kit.invoke('transcode.status');
    state.status = s;
    applyFfmpeg(s.tools);
    if (!state.modeReady) {
      setMode(s.mode || 'auto');
      state.modeReady = true;
    }
    return s;
  }

  $('#ffmpeg-state').addEventListener('click', () => {
    showView('settings');
    if (state.status && state.status.tools && state.status.tools.some((t) => t.name === 'ffmpeg' && !t.ready)) {
      toast('普通 .mtv 复制不需要 ffmpeg；要处理特殊文件时在设置页点「安装」', 'info', 4500);
    }
  });

  // ---------------- 文件列表 ----------------

  function renderFiles() {
    const box = $('#mtv-list');
    Kit.clear(box);
    if (!state.files.length) {
      box.append(Kit.h('div', { class: 'mg-empty' },
        Kit.h('div', { class: 'mg-empty-title' }, '还没有添加 .mtv 文件'),
        Kit.h('div', { class: 'kit-muted' }, '点「添加文件」或「添加整个目录」；整个目录会自动递归找视频文件。')));
    } else {
      for (const file of state.files) {
        const row = Kit.h('div', { class: 'mg-file' },
          Kit.h('div', { class: 'mg-file-main' },
            Kit.h('div', { class: 'mg-file-name', title: file.path }, file.name),
            Kit.h('div', { class: 'mg-file-path kit-muted', title: file.path }, file.path)),
          Kit.h('div', { class: 'mg-file-size kit-muted' }, Kit.formatBytes(file.size || 0)),
          Kit.h('button', {
            class: 'kit-btn sm ghost',
            type: 'button',
            onClick: () => {
              state.files = state.files.filter((f) => f.path !== file.path);
              renderFiles();
            }
          }, '移除'));
        box.append(row);
      }
    }
    const totalSize = state.files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
    const summary = $('#mtv-summary');
    if (summary) {
      summary.textContent = state.files.length
        ? `共 ${state.files.length} 个文件 · ${Kit.formatBytes(totalSize)}`
        : '';
    }
    const start = $('#btn-start');
    if (start) start.disabled = !state.files.length;
  }

  async function addPaths(paths) {
    if (!paths || !paths.length) return 0;
    const r = await Kit.invoke('transcode.add', { paths });
    const known = new Set(state.files.map((f) => f.path));
    let added = 0;
    for (const file of r.files || []) {
      if (known.has(file.path)) continue;
      known.add(file.path);
      state.files.push(file);
      added++;
    }
    renderFiles();
    if (added) toast(`已添加 ${added} 个视频文件`, 'ok', 2000);
    if (r.skipped && r.skipped.length) {
      toast(`${r.skipped.length} 个文件没加进来：${r.skipped[0].reason}`, 'warn', 4500);
    }
    if (r.capped) toast('文件太多，只收前 200 个', 'warn', 4000);
    return added;
  }

  $('#btn-add-files').addEventListener('click', async () => {
    try {
      const list = await Kit.invoke('kit:pick.files', {
        title: '选择要转换的视频文件',
        filters: [
          { name: '芒果TV MTV / 常见视频', extensions: ['mtv', 'mp4', 'm4v', 'mkv', 'ts', 'flv', 'mov', 'avi', 'wmv'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      });
      await addPaths(list);
    } catch (err) {
      Kit.handleError(err);
    }
  });

  $('#btn-add-dir').addEventListener('click', async () => {
    try {
      const r = await Kit.invoke('transcode.choose');
      if (!r || r.canceled) return;
      const known = new Set(state.files.map((f) => f.path));
      let added = 0;
      for (const file of r.files || []) {
        if (known.has(file.path)) continue;
        known.add(file.path);
        state.files.push(file);
        added++;
      }
      renderFiles();
      if (!added) toast('这个目录里没有新的视频文件', 'warn', 3000);
      else toast(`目录里找到 ${added} 个视频文件`, 'ok', 2500);
      if (r.capped) toast('文件太多，只收前 200 个', 'warn', 4000);
    } catch (err) {
      Kit.handleError(err);
    }
  });

  $('#btn-clear-files').addEventListener('click', () => {
    if (!state.files.length) return;
    state.files = [];
    renderFiles();
  });

  async function addTypedPath() {
    const value = $('#mtv-path').value.trim();
    if (!value) {
      toast('先粘贴 .mtv 文件或文件夹的完整路径', 'warn');
      return;
    }
    try {
      const added = await addPaths([value]);
      if (added) $('#mtv-path').value = '';
    } catch (err) {
      Kit.handleError(err);
    }
  }

  $('#btn-add-path').addEventListener('click', () => { addTypedPath().catch(Kit.handleError); });
  $('#mtv-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addTypedPath().catch(Kit.handleError);
    }
  });

  // ---------------- 模式 / 输出目录 ----------------

  function setMode(mode) {
    for (const input of document.querySelectorAll('input[name="mode"]')) {
      input.checked = input.value === mode;
    }
  }

  function currentMode() {
    const checked = document.querySelector('input[name="mode"]:checked');
    return checked ? checked.value : 'auto';
  }

  for (const input of document.querySelectorAll('input[name="mode"]')) {
    input.addEventListener('change', async () => {
      try {
        await Kit.invoke('kit:settings.set', { transcodeMode: currentMode() });
      } catch (err) {
        Kit.handleError(err);
      }
    });
  }

  $('#btn-pick-out').addEventListener('click', async () => {
    try {
      const dir = await Kit.invoke('kit:pick.dir', { title: '选择转好的 MP4 放哪里', defaultPath: $('#out-dir').value || undefined });
      if (!dir) return;
      $('#out-dir').value = dir;
      await Kit.invoke('kit:settings.set', { outputDir: dir });
      toast(`输出目录：${dir}`, 'ok', 2500);
    } catch (err) {
      Kit.handleError(err);
    }
  });

  $('#btn-start').addEventListener('click', async () => {
    if (!state.files.length) {
      toast('先添加要转换的 .mtv 文件', 'warn');
      return;
    }
    try {
      await Kit.busy($('#btn-start'), async () => {
        const job = await Kit.invoke('transcode.start', {
          files: state.files.map((f) => ({ path: f.path, name: f.name })),
          mode: currentMode(),
          outDir: $('#out-dir').value.trim()
        });
        toast(`已开始转码：${job.title}`, 'ok');
        showView('jobs');
        if (state.jobs) await state.jobs.refresh();
      });
    } catch (err) {
      Kit.handleError(err);
    }
  });

  renderFiles();

  // ---------------- 老版客户端下载（链接常驻，正常 .mtv 用不到） ----------------

  const OLD_CLIENT_URL = 'https://wwbve.lanzoub.com/b00g4oezdi';

  $('#btn-old-client').addEventListener('click', () => {
    Kit.invoke('kit:open.external', { url: OLD_CLIENT_URL }).catch(Kit.handleError);
  });

  // ---------------- 任务与历史 ----------------

  state.jobs = await Kit.mountJobs($('#jobs'), {
    emptyTitle: '还没有转码任务',
    emptyText: '选好 .mtv 文件、点「开始转码」以后，每个文件的进度会显示在这里。',
    onChange: (c) => {
      const el = $('#job-count');
      el.textContent = c.active ? String(c.active) : '';
      el.classList.toggle('kit-hidden', !c.active);
    }
  });
  state.history = await Kit.mountHistory($('#history'), {
    emptyText: '转好的 MP4 会记在这里，方便找回文件。'
  });

  $('#btn-clear-jobs').addEventListener('click', async () => {
    try {
      if (state.jobs) await state.jobs.clearFinished();
    } catch (err) {
      Kit.handleError(err);
    }
  });

  // ---------------- 设置 ----------------

  await Kit.mountTools($('#tools'));

  // ---------------- 启动 ----------------

  await Kit.bindSettings(document);
  showView = Kit.tabs(document);
  await refreshStatus().catch(Kit.handleError);

  window.__appReady = true;
})();
