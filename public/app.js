(() => {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Capture ?token=... from Mobile QR URL & persist in sessionStorage
  const urlParams = new URLSearchParams(location.search);
  const urlToken = urlParams.get('token');
  if (urlToken) {
    sessionStorage.setItem('agy_host_token', urlToken);
    history.replaceState({}, '', location.pathname);
  }
  const authToken = () => sessionStorage.getItem('agy_host_token') || '';

  async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    const tok = authToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const resp = await fetch(path, { ...opts, headers });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  function renderMarkdown(md) {
    let html = esc(md || '');
    html = html.replace(/```([\s\S]*?)```/g, (_, code) => `<pre>${code.trim()}</pre>`);
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/^&gt;\s?(.*)$/gm, '<blockquote style="margin:4px 0;padding-left:10px;border-left:2px solid var(--accent);color:var(--muted)">$1</blockquote>');
    return html;
  }

  let state = {
    bootstrap: null,
    sessions: [],
    activeId: null,
    harnesses: {},
    doneTasks: [],
    doneConnected: false,
    doneError: '',
  };

  function activeSession() {
    return state.sessions.find(s => s.id === state.activeId) || null;
  }

  function renderSidebar() {
    const b = state.bootstrap;
    if (!b) return;
    $('#modeBadge').textContent = b.demo ? 'DEMO' : `v${b.version}`;
    $('#wsPath').textContent = b.activeWorkspace || '—';
    $('#wsPath').title = b.activeWorkspace || '';

    const roots = state.sessions.filter(s => !s.parentId);
    const childrenByParent = new Map();
    for (const s of state.sessions) {
      if (s.parentId) {
        if (!childrenByParent.has(s.parentId)) childrenByParent.set(s.parentId, []);
        childrenByParent.get(s.parentId).push(s);
      }
    }

    const ordered = [];
    for (const r of roots) {
      ordered.push({ s: r, isChild: false });
      const kids = childrenByParent.get(r.id) || [];
      for (const k of kids) ordered.push({ s: k, isChild: true });
    }
    // Orphan children fallback
    for (const s of state.sessions) {
      if (s.parentId && !roots.some(r => r.id === s.parentId)) ordered.push({ s, isChild: true });
    }

    $('#sessionList').innerHTML = ordered.map(({ s, isChild }) => {
      const hm = state.harnesses[s.harness] || { short: s.harness, color: '#7c5cff' };
      const active = s.id === state.activeId;
      return `<div class="session-item${active ? ' active' : ''}${isChild ? ' child' : ''}" data-id="${esc(s.id)}">
        <span class="h-dot${s.status === 'running' ? ' running' : ''}" style="background:${hm.color}"></span>
        <div class="session-meta">
          <div class="session-title">${esc(s.title)}</div>
          <div class="session-sub"><span>${esc(hm.short)}</span><span>· ${s.status === 'running' ? '运行中…' : `${s.messages.length} 条`}</span></div>
        </div>
        <button type="button" class="del-session" data-del="${esc(s.id)}" title="删除会话">×</button>
      </div>`;
    }).join('') || `<div style="padding:18px 8px;text-align:center;color:var(--muted);font-size:11px">点击上方「＋ 新建会话」开始</div>`;
  }

  function renderMain() {
    const s = activeSession();
    const msgHost = $('#messages');
    if (!s) {
      $('#activeTitle').textContent = 'AntigravityHost';
      $('#activeHarnessChip').textContent = 'AGY';
      $('#activeHarnessChip').style.background = '#7c5cff';
      $('#stopBtn').style.display = 'none';
      msgHost.innerHTML = `<div class="welcome">
        <h2>✦ One Host for Antigravity & Your Agent Team</h2>
        <p>主会话跑你最爱的 <strong>Antigravity (agy)</strong>，输入框直接敲 <code>#claude</code> / <code>#codex</code> / <code>#grok</code> 并行派单，或手机扫码远程遥控。</p>
        <div class="quick-prompts">
          <button type="button" data-sample="梳理当前工作区的核心架构并给出 3 个高价值优化建议">分析当前工作区</button>
          <button type="button" data-sample="#claude #codex 并行评审最新代码改动并检查边界问题">#claude #codex 并行评审</button>
          <button type="button" data-sample="#grok 调研 2026 MCP Streamable HTTP 最佳实践">#grok 调研趋势</button>
        </div>
      </div>`;
      return;
    }

    const hm = state.harnesses[s.harness] || { label: s.harness, short: s.harness, color: '#7c5cff' };
    $('#activeTitle').textContent = s.title;
    $('#activeHarnessChip').textContent = hm.short;
    $('#activeHarnessChip').style.background = hm.color;
    $('#effortSelect').value = s.effort || 'high';
    $('#modeSelect').value = s.mode || 'auto';
    $('#stopBtn').style.display = s.status === 'running' ? 'inline-flex' : 'none';

    if (!s.messages.length) {
      msgHost.innerHTML = `<div class="welcome">
        <h2>${esc(hm.label)} 会话已就绪</h2>
        <p>工作区：<code>${esc(s.workspace)}</code><br>直接输入指令，或敲 <code>#</code> 派生并行子会话给其他 Agent。</p>
        <div class="quick-prompts">
          <button type="button" data-sample="总结当前项目目录结构和下一步优先级">总结项目结构</button>
          <button type="button" data-sample="#claude 帮我检查最近的提交是否有潜在风险">#claude 审改动</button>
        </div>
      </div>`;
      return;
    }

    msgHost.innerHTML = s.messages.map(m => {
      const mMeta = state.harnesses[m.harness] || hm;
      const thoughtHtml = m.thoughts
        ? `<details class="thought-box"><summary>💭 Reasoning / 思考过程</summary><div style="margin-top:5px;white-space:pre-wrap">${esc(m.thoughts)}</div></details>`
        : '';
      const toolsHtml = m.tools?.length
        ? `<div class="tool-row">${m.tools.map(t => `<span class="tool-pill"><span class="ok">⚡</span>${esc(t.name)}${t.summary ? ` · ${esc(t.summary.slice(0, 32))}` : ''}</span>`).join('')}</div>`
        : '';
      return `<article class="msg ${m.role}" data-mid="${esc(m.id)}">
        <div class="msg-head">
          <strong>${m.role === 'user' ? '你' : esc(mMeta.label)}</strong>
          <span>${m.status === 'running' ? '● 流式输出中…' : new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
        ${thoughtHtml}
        ${toolsHtml}
        <div class="msg-body">${renderMarkdown(m.content || (m.status === 'running' ? '思考中…' : ''))}</div>
      </article>`;
    }).join('');
    msgHost.scrollTop = msgHost.scrollHeight;
  }

  function renderInspector() {
    const b = state.bootstrap;
    if (!b) return;
    $('#hostModeLabel').textContent = b.hostMode === 'lan' ? 'LAN + Local' : 'Loopback';

    $('#harnessChips').innerHTML = Object.values(state.harnesses)
      .filter(h => h.id !== 'demo')
      .map(h => `<span class="chip${h.installed ? ' ok' : ''}" title="${esc(h.path || '未安装')}">${h.installed ? '✓' : '○'} ${esc(h.short)}</span>`)
      .join('');

    const plugins = b.agy?.plugins || [];
    $('#pluginCount').textContent = String(plugins.length);
    $('#pluginList').innerHTML = plugins.length
      ? plugins.map(p => `<div style="display:flex;justify-content:space-between;gap:6px"><strong>${esc(p.name)}</strong><span style="color:var(--muted)">${esc(p.components || p.version)}</span></div>`).join('')
      : `<span style="color:var(--muted)">未检测到 agy 插件</span>`;

    const mcps = b.agy?.mcpServers || [];
    $('#mcpCount').textContent = String(mcps.length);
    $('#mcpList').innerHTML = mcps.length
      ? mcps.map(m => `<span class="chip ok">🔌 ${esc(m)}</span>`).join('')
      : `<span style="color:var(--muted);font-size:11px">暂无已配置 MCP</span>`;

    renderGit(b.git);
    renderDonePanel();
  }

  function renderGit(git) {
    if (!git || !git.isRepo) {
      $('#gitBranch').textContent = '非 Git 目录';
      $('#gitFiles').innerHTML = `<span style="color:var(--muted);font-size:11px">当前工作区未初始化 Git</span>`;
      $('#gitDiffStat').textContent = '';
      return;
    }
    $('#gitBranch').textContent = `⎇ ${git.branch}`;
    $('#gitFiles').innerHTML = git.changed?.length
      ? git.changed.slice(0, 18).map(l => `<div class="git-line">${esc(l)}</div>`).join('')
      : `<span style="color:var(--green);font-size:11px">✓ 工作树干净</span>`;
    $('#gitDiffStat').textContent = git.diffStat || '';
  }

  function renderDonePanel() {
    if (!state.doneConnected) {
      $('#doneStatus').textContent = state.doneError || '启动桌面 D-one Agent 即可自动同步任务并打勾 ✓';
      $('#doneTaskList').innerHTML = '';
      return;
    }
    $('#doneStatus').textContent = `已连接 D-one MCP · 共 ${state.doneTasks.length} 条任务（完成后自动打勾 ✓）`;
    $('#doneTaskList').innerHTML = state.doneTasks.slice(0, 12).map(t => `
      <div class="done-task${t.done ? ' done' : ''}">
        <span>${t.done ? '✓' : '○'}</span>
        <span class="done-task-text" title="${esc(t.text)}">${esc(t.text)}</span>
        ${t.done ? '' : `<button type="button" class="done-run-btn" data-done-id="${esc(t.id)}" data-done-text="${esc(t.text)}">▶ 领单</button>`}
      </div>
    `).join('') || `<div style="color:var(--muted);font-size:11px">D-one 清单为空</div>`;
  }

  async function refreshDone() {
    try {
      const res = await api('/api/done/tasks');
      state.doneConnected = Boolean(res.ok);
      state.doneTasks = res.ok ? (res.data?.tasks || []) : [];
      state.doneError = res.ok ? '' : (res.error || '未连接 D-one');
    } catch (e) {
      state.doneConnected = false;
      state.doneError = e.message;
    }
    renderDonePanel();
  }

  function renderHashMenu(query) {
    const menu = $('#hashMenu');
    const items = Object.values(state.harnesses).filter(h => h.id !== 'demo' && (!query || h.id.includes(query) || h.short.toLowerCase().includes(query)));
    if (!items.length) { menu.classList.remove('open'); return; }
    menu.innerHTML = items.map(h => `
      <button type="button" class="hash-opt" data-hash="#${h.id}">
        <span><strong style="color:${h.color}">#${h.id}</strong> · ${esc(h.label)}</span>
        <small class="${h.installed ? 'ready' : ''}">${h.installed ? '✓ 就绪' : '未装 CLI'}</small>
      </button>
    `).join('');
    menu.classList.add('open');
  }

  function connectSSE() {
    const tok = authToken();
    const es = new EventSource(`/api/events${tok ? `?token=${encodeURIComponent(tok)}` : ''}`);
    es.addEventListener('session_created', e => {
      const { session } = JSON.parse(e.data);
      if (!state.sessions.some(x => x.id === session.id)) state.sessions.unshift(session);
      renderSidebar();
    });
    es.addEventListener('session_updated', e => {
      const { session } = JSON.parse(e.data);
      const idx = state.sessions.findIndex(x => x.id === session.id);
      if (idx >= 0) state.sessions[idx] = session;
      else state.sessions.unshift(session);
      renderSidebar();
      if (session.id === state.activeId) renderMain();
    });
    es.addEventListener('message_delta', e => {
      const { sessionId, messageId, text } = JSON.parse(e.data);
      const s = state.sessions.find(x => x.id === sessionId);
      const m = s?.messages.find(x => x.id === messageId);
      if (m) { m.content += text; if (sessionId === state.activeId) renderMain(); }
    });
    es.addEventListener('thought_delta', e => {
      const { sessionId, messageId, text } = JSON.parse(e.data);
      const s = state.sessions.find(x => x.id === sessionId);
      const m = s?.messages.find(x => x.id === messageId);
      if (m) { m.thoughts += text; if (sessionId === state.activeId) renderMain(); }
    });
    es.addEventListener('tool_event', e => {
      const { sessionId, messageId, tool } = JSON.parse(e.data);
      const s = state.sessions.find(x => x.id === sessionId);
      const m = s?.messages.find(x => x.id === messageId);
      if (m) { m.tools.push(tool); if (sessionId === state.activeId) renderMain(); }
    });
    es.addEventListener('session_done', e => {
      const { session } = JSON.parse(e.data);
      const idx = state.sessions.findIndex(x => x.id === session.id);
      if (idx >= 0) state.sessions[idx] = session;
      renderSidebar();
      if (session.id === state.activeId) renderMain();
    });
    es.addEventListener('done_synced', () => refreshDone());
    es.addEventListener('session_deleted', e => {
      const { id } = JSON.parse(e.data);
      state.sessions = state.sessions.filter(s => s.id !== id && s.parentId !== id);
      if (state.activeId === id) state.activeId = state.sessions[0]?.id || null;
      renderSidebar();
      renderMain();
    });
  }

  async function sendPrompt(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return;
    let s = activeSession();
    if (!s) {
      const created = await api('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          harness: $('#newHarnessSelect').value,
          effort: $('#effortSelect').value,
          mode: $('#modeSelect').value,
        }),
      });
      s = created.session;
      if (!state.sessions.some(x => x.id === s.id)) state.sessions.unshift(s);
      state.activeId = s.id;
    }
    $('#promptInput').value = '';
    $('#hashMenu').classList.remove('open');
    const res = await api(`/api/sessions/${s.id}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        prompt: text,
        effort: $('#effortSelect').value,
        mode: $('#modeSelect').value,
      }),
    });
    if (res.delegated && res.children?.length === 1) {
      state.activeId = res.children[0].id;
    }
    renderSidebar();
    renderMain();
  }

  // Event bindings
  $('#newSessionBtn').onclick = async () => {
    const created = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        harness: $('#newHarnessSelect').value,
        effort: $('#effortSelect').value,
        mode: $('#modeSelect').value,
      }),
    });
    if (!state.sessions.some(x => x.id === created.session.id)) state.sessions.unshift(created.session);
    state.activeId = created.session.id;
    $('#sidebar').classList.remove('open');
    renderSidebar();
    renderMain();
    $('#promptInput').focus();
  };

  $('#sessionList').onclick = async e => {
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      e.stopPropagation();
      await api(`/api/sessions/${delBtn.dataset.del}`, { method: 'DELETE' });
      return;
    }
    const item = e.target.closest('.session-item');
    if (!item) return;
    state.activeId = item.dataset.id;
    $('#sidebar').classList.remove('open');
    renderSidebar();
    renderMain();
  };

  $('#messages').onclick = e => {
    const btn = e.target.closest('[data-sample]');
    if (btn) sendPrompt(btn.dataset.sample);
  };

  $('#composerForm').onsubmit = e => {
    e.preventDefault();
    sendPrompt($('#promptInput').value);
  };

  $('#promptInput').oninput = e => {
    const val = e.target.value;
    const m = val.match(/(?:^|\s)#([a-z0-9-]*)$/i);
    if (m) renderHashMenu(m[1].toLowerCase());
    else $('#hashMenu').classList.remove('open');
  };

  $('#promptInput').onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendPrompt($('#promptInput').value);
    }
    if (e.key === 'Escape') $('#hashMenu').classList.remove('open');
  };

  $('#hashMenu').onclick = e => {
    const opt = e.target.closest('[data-hash]');
    if (!opt) return;
    const inp = $('#promptInput');
    inp.value = inp.value.replace(/(^|\s)#[a-z0-9-]*$/i, `$1${opt.dataset.hash} `);
    $('#hashMenu').classList.remove('open');
    inp.focus();
  };

  $('#stopBtn').onclick = async () => {
    if (!state.activeId) return;
    await api(`/api/sessions/${state.activeId}/stop`, { method: 'POST' });
  };

  $('#handoffSelect').onchange = async e => {
    const target = e.target.value;
    e.target.value = '';
    if (!target || !state.activeId) return;
    const note = window.prompt(`交接上下文给 ${target.toUpperCase()}（可选补充指令）：`, '') ?? '';
    const res = await api(`/api/sessions/${state.activeId}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ targetHarness: target, note }),
    });
    state.activeId = res.session.id;
    renderSidebar();
    renderMain();
  };

  $('#switchWsBtn').onclick = async () => {
    const next = window.prompt('输入本地工作区绝对路径：', state.bootstrap?.activeWorkspace || '');
    if (!next) return;
    try {
      const res = await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: next.trim() }) });
      state.bootstrap.activeWorkspace = res.activeWorkspace;
      state.bootstrap.git = res.git;
      renderSidebar();
      renderGit(res.git);
    } catch (err) {
      alert(err.message);
    }
  };

  document.querySelectorAll('.tabs button').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === `pane-${btn.dataset.tab}`));
      if (btn.dataset.tab === 'done') refreshDone();
    };
  });

  $('#refreshGitBtn').onclick = async () => renderGit(await api('/api/git'));
  $('#refreshDoneBtn').onclick = refreshDone;
  $('#doneTaskList').onclick = async e => {
    const btn = e.target.closest('[data-done-id]');
    if (!btn) return;
    const res = await api('/api/done/run', {
      method: 'POST',
      body: JSON.stringify({ taskId: btn.dataset.doneId, text: btn.dataset.doneText, harness: $('#newHarnessSelect').value }),
    });
    state.activeId = res.session.id;
    $('#inspector').classList.remove('open');
    renderSidebar();
    renderMain();
  };

  $('#qrBtn').onclick = () => {
    if (!state.bootstrap) return;
    $('#qrBox').innerHTML = state.bootstrap.qrSvg || '';
    $('#lanUrlBox').textContent = state.bootstrap.lanUrl || state.bootstrap.localUrl;
    $('#qrModal').classList.add('open');
  };
  $('#closeQrBtn').onclick = () => $('#qrModal').classList.remove('open');
  $('#copyLanBtn').onclick = () => {
    const txt = $('#lanUrlBox').textContent;
    navigator.clipboard?.writeText(txt);
    $('#copyLanBtn').textContent = '已复制 ✓';
    setTimeout(() => { $('#copyLanBtn').textContent = '复制配对链接'; }, 1500);
  };

  $('#themeBtn').onclick = () => {
    document.body.classList.toggle('theme-paper');
    localStorage.setItem('agy_host_theme', document.body.classList.contains('theme-paper') ? 'paper' : 'dark');
  };
  if (localStorage.getItem('agy_host_theme') === 'paper') document.body.classList.add('theme-paper');

  $('#openSidebarBtn').onclick = () => { $('#sidebar').classList.toggle('open'); $('#inspector').classList.remove('open'); };
  $('#openInspectorBtn').onclick = () => { $('#inspector').classList.toggle('open'); $('#sidebar').classList.remove('open'); };

  // Boot
  (async () => {
    const boot = await api('/api/bootstrap');
    state.bootstrap = boot;
    state.harnesses = boot.harnesses || {};
    state.sessions = boot.sessions || [];
    state.activeId = state.sessions[0]?.id || null;
    if (boot.demo) $('#newHarnessSelect').value = 'agy';
    renderSidebar();
    renderMain();
    renderInspector();
    connectSSE();
    refreshDone();
  })();
})();
