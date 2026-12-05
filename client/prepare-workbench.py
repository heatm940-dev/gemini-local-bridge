"""Embed the existing web workbench and add desktop-only navigation."""
from pathlib import Path
import json
import sys

root = Path(__file__).resolve().parent.parent
source = Path(sys.argv[2]) if len(sys.argv) > 2 else root / "src" / "console.html"
# 诊断面板里的版本号从 package.json 读，别在这里写死——否则每发一版都要记得改这行。
version = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
page = source.read_text(encoding="utf-8")
page = page.replace("</head>", """
<style>
  body{padding:0}
  .desktop-layout{display:grid;grid-template-columns:188px minmax(0,1fr);height:100vh;overflow:hidden}
  .desktop-nav{background:#fbfcfa;border-right:1px solid var(--line);padding:20px 12px;display:flex;flex-direction:column;gap:7px}
  .desktop-nav button{background:transparent;border:0;text-align:left;padding:11px 14px;color:var(--muted)}
  .desktop-nav button[aria-current="page"]{background:#e5eee8;color:#163631}
  .desktop-view{overflow:auto;padding:24px clamp(14px,2.8vw,42px) 40px}
  #desktopSetup[hidden], #desktopHome[hidden]{display:none}
  .setup-shell{max-width:960px;margin:auto}
  .setup-intro{color:var(--muted);margin:0 0 18px}
  .setup-section{border:1px solid var(--line);border-radius:12px;background:#f7faf7;padding:17px;margin-top:12px}
  .setup-section h3{margin:0 0 7px}
  .setup-section p{margin:0 0 10px}
  #desktopEnvironment{overflow-wrap:anywhere;margin:0 0 12px}
  #desktopPath{color:var(--muted);font-size:12px;overflow-wrap:anywhere;margin:7px 0 12px}
  #liveRoute{font-weight:600;margin-top:9px}
  #desktopHome .grid > .card:only-child{grid-column:1/-1}
  #setupOptions label{font-size:14px;color:var(--ink);display:flex;align-items:center;gap:9px;margin:9px 0}
  #setupOptions input[type="checkbox"]{width:auto;accent-color:var(--accent)}
  #setupOptions select{max-width:420px}
  #setupOptions [hidden]{display:none}
  #setupActions{display:flex;gap:8px;flex-wrap:wrap}
  #desktopComponent[hidden]{display:none}
</style>
</head>""")
page = page.replace('<div class="wrap">', """
<div class="desktop-layout">
<nav class="desktop-nav" aria-label="工作台导航">
  <button id="desktopHomeBtn" aria-current="page">工作台</button>
  <button id="desktopSetupBtn">安装与配置</button>
</nav>
<div class="desktop-view">
<section id="desktopSetup" class="card setup-shell" hidden>
  <h2>安装与配置</h2>
  <p class="setup-intro">检查这台电脑能否运行本地桥，按需补齐缺少的组件。</p>
  <div class="setup-section">
    <h3>环境与连接检查</h3>
    <p id="desktopEnvironment" role="status">正在读取安装状态…</p>
    <p id="desktopCheckResult" role="status"></p>
    <button id="desktopCheckBtn">开始体检</button>
    <button id="desktopRecover" hidden>恢复只读设置</button>
    <button id="desktopDiagnostic">预览脱敏诊断</button>
    <pre id="desktopDiagnosticText" hidden style="white-space:pre-wrap" tabindex="0"></pre>
    <button id="desktopDiagnosticCopy" hidden>复制诊断</button>
    <button id="desktopStart" class="btn-green" hidden>启动本地桥</button>
    <button id="desktopChoose" hidden>找回已有安装</button>
  </div>
  <div id="desktopComponent" class="setup-section" hidden>
    <h3>Windows 桌面组件</h3>
    <p>下载 Windows MCP 0.8.5。安装后让这台桥的启动环境能找到 windows-mcp.exe，再回这里重新检测。</p>
    <button id="desktopDownload" class="btn-green">打开发行下载页</button>
    <button id="desktopRecheck">重启并重新检测</button>
    <p id="desktopComponentResult" role="status"></p>
  </div>
  <div id="setupOptions" class="setup-section" hidden>
    <h3>选择要准备的功能</h3>
    <p>本地桥的基础组件按需安装。下面的功能可自行增减。</p>
    <label><input type="checkbox" id="setupPython"> Python · 运行 Python 脚本</label>
    <label><input type="checkbox" id="setupDesktop"> 桌面操作 · 让 AI 与 Windows 界面交互</label>
    <div id="setupNewOptions">
      <label><input type="checkbox" id="setupWrite"> 允许修改工作区里的文件</label>
      <label><input type="checkbox" id="setupCommands"> 允许执行命令</label>
      <label><input type="checkbox" id="setupAutostart"> 登录 Windows 后自动启动</label>
      <label for="setupConnection">怎么连接网页 AI</label>
      <select id="setupConnection"><option value="local">先在本机使用</option><option value="quick">申请临时 HTTPS 地址</option><option value="existing">使用我已有的 HTTPS 地址</option></select>
      <input id="setupOrigin" aria-label="自己的 HTTPS 地址" placeholder="https://…" hidden>
      <div class="row"><input id="setupWorkspace" aria-label="工作区文件夹" placeholder="默认使用安装目录里的 workspaces"><button id="setupFolder">选择项目文件夹</button></div>
    </div>
    <p id="setupRequirements" role="status"></p>
    <div id="setupActions"><button id="setupApply" class="btn-green">按勾选安装</button><button id="setupCancel" hidden>取消本次安装</button></div>
  </div>
</section>
<div class="wrap" id="desktopHome">
""", 1)
page = page.replace('<script>', '</div></div>\n<script>', 1)
page = page.replace('<div id="stPublicSub"', '<div id="liveRoute" role="status"></div>\n        <div id="stPublicSub"', 1)
page = page.replace('<button id="refreshBtn">', '<button id="homeStart" class="btn-green" hidden>启动本地桥</button><button id="refreshBtn">', 1)
page = page.replace("await fetch('/')", "await apiFetch('/api/status')")
page = page.replace("    showMsg('读取状态失败：' + err.message, true);", """
    $('stateText').textContent = '本机服务未连接';
    $('stateBadge').className = 'badge paused-badge';
    $('stLocal').textContent = '本机服务未连接';
    $('stLocalSub').textContent = '检查「安装与配置」，或在环境已齐全时启动本地桥。';
    $('liveRoute').textContent = '等待本机服务恢复';
    $('mcpUrl').value = '';
    showMsg('读取状态失败：' + err.message, true);""")
page = page.replace('function applyLoadedStatus(data) {', """function applyLoadedStatus(data) {
    if ($('homeStart')) $('homeStart').hidden = true;
    if ($('desktopConnectionMode')) {
      const origin = data.settings.publicOrigin || '';
      $('desktopConnectionMode').value = data.settings.installerConnection === 'quick' ? 'quick' : (origin ? 'existing' : 'local');
      $('desktopConnectionOrigin').hidden = $('desktopConnectionMode').value !== 'existing';
      $('desktopConnectionOrigin').value = origin;
    }
    fetch('/desktop/route').then(r => r.json()).then(result => {
      $('liveRoute').textContent = result.result || result.error || '公网检测失败';
    }).catch(() => { $('liveRoute').textContent = '公网检测失败'; });""", 1)
page = page.replace('<label>MCP 接入地址', """
      <label for="desktopConnectionMode">接入方式</label>
      <div class="row">
        <select id="desktopConnectionMode">
          <option value="local">仅本机测试</option>
          <option value="quick">申请临时 HTTPS</option>
          <option value="existing">使用固定 HTTPS</option>
        </select>
        <button id="desktopConnectionApply" class="btn-green">应用接入方式</button>
      </div>
      <input id="desktopConnectionOrigin" aria-label="固定 HTTPS 域名" placeholder="https://…" hidden>
      <p id="desktopConnectionFeedback" role="status" class="muted"></p>
      <label>MCP 接入地址""", 1)
page = page.replace("</body>", """
<script>
const desktopShow = async (setup, check = false) => {
  $('desktopHome').hidden = setup;
  $('desktopSetup').hidden = !setup;
  $('desktopHomeBtn').setAttribute('aria-current', setup ? 'false' : 'page');
  $('desktopSetupBtn').setAttribute('aria-current', setup ? 'page' : 'false');
  if (!setup) return;
  try {
    const info = await fetch('/desktop/environment').then(r => r.json());
    const status = info.configured && info.controlReady
      ? await apiFetch('/api/status').then(r => r.json()) : {};
    $('desktopStart').hidden = !info.configured || !!status.ok;
    $('desktopChoose').hidden = info.firstSetup || !!info.configured;
    $('setupOptions').hidden = !info.firstSetup;
    $('desktopRecover').hidden = !info.settingsDamaged;
    $('setupNewOptions').hidden = !!info.configured;
    $('desktopEnvironment').textContent = status.ok
      ? (info.firstSetup ? '本地桥正在运行。需要补装组件时，可在下方选择。' : '本地桥正在运行。')
      : info.configured ? (info.startupProblem || '已找到原来的安装。请启动本地桥后再试。')
      : info.firstSetup ? '第一次使用时，会先检查电脑里已安装的组件。'
      : '如果你移动过目录，可以找回原来的安装。';
    if (check) {
      $('desktopCheckResult').textContent = '正在检查本机服务和接入地址…';
      if (info.firstSetup && !info.settingsDamaged) await checkSetup(false);
      const runtimeIssues = Object.values(status.runtimeProblems || {}).filter(Boolean);
      if (info.settingsDamaged) {
        $('desktopCheckResult').textContent = info.startupProblem;
      } else if (runtimeIssues.length) {
        $('desktopCheckResult').textContent = runtimeIssues.join(' ');
      } else if (status.workspaceProblem) {
        $('desktopCheckResult').textContent = status.workspaceProblem.message + ' 可从「工作台」修改主工作区。';
      } else if (status.ok) {
        const probe = await fetch('/desktop/route').then(r => r.json());
        $('desktopCheckResult').textContent = '本地桥运行正常。' +
          (probe.result || probe.error || '公网检测失败。');
      } else {
        $('desktopCheckResult').textContent = info.configured
          ? (info.startupProblem || '本地桥还没连上。请点「启动本地桥」，稍等几秒再检查。')
          : (info.firstSetup ? '本机还没完成配置。请查看下方的组件检查结果。' : '请先找回原来的安装。');
      }
    }
  } catch (err) {
    $('desktopEnvironment').textContent = '无法读取本机状态。请重新体检。';
    if (check) $('desktopCheckResult').textContent = '检查未完成。' + err.message;
  }
};
const changeMode = $('desktopConnectionMode');
const changeOrigin = $('desktopConnectionOrigin');
changeMode.onchange = () => { changeOrigin.hidden = changeMode.value !== 'existing'; };
$('desktopConnectionApply').onclick = async () => {
  const feedback = $('desktopConnectionFeedback');
  const info = await fetch('/desktop/environment').then(r => r.json());
  if (!info.configured || info.settingsDamaged) {
    feedback.textContent = '请先在「安装与配置」完成安装或恢复设置。';
    return;
  }
  const plan = {connection: changeMode.value, origin: changeMode.value === 'existing' ? changeOrigin.value.trim() : ''};
  if (plan.connection === 'existing') {
    try {
      const url = new URL(plan.origin);
      if (url.protocol !== 'https:' || url.origin !== plan.origin.replace(/[/]+$/, '')) throw Error();
    } catch { feedback.textContent = '请填写完整 HTTPS 域名及可选端口。'; return; }
  }
  if (!confirm('应用接入方式需要重启服务，正在运行的任务可能中断。地址变化时，请在网页端更新连接。继续？')) return;
  const button = $('desktopConnectionApply');
  button.disabled = true;
  try {
    feedback.textContent = '正在停止旧服务并准备接入组件…';
    const status = await apiFetch('/api/status').then(r => r.json());
    if (status.ok) {
      const stop = await apiFetch('/api/shutdown', {method:'POST'}).then(r => r.json());
      if (!stop.ok) throw Error(stop.error || '无法停止服务。');
      for (let i = 0; i < 25; i++) {
        await new Promise(r => setTimeout(r, 250));
        const stopped = await apiFetch('/api/status').then(r => r.json());
        if (!stopped.ok) break;
      }
    }
    const changed = await setupRequest('connection', plan);
    if (!changed.ok) throw Error(changed.error || '未能应用接入方式。');
    const start = await fetch('/desktop/start', {method:'POST'}).then(r => r.json());
    if (!start.ok) throw Error(start.error || '请手动启动本地桥。');
    feedback.textContent = '接入方式已保存。正在启动，请留意上方接入状态。';
    for (let i = 0; i < 110; i++) {
      await new Promise(r => setTimeout(r, 650));
      const ready = await apiFetch('/api/status').then(r => r.json());
      if (ready.ok) { applyLoadedStatus(ready); return; }
      const environment = await fetch('/desktop/environment').then(r => r.json());
      if (environment.startupProblem) throw Error(environment.startupProblem);
    }
    feedback.textContent = '暂未连接。请在「安装与配置」查看体检结果。';
  } catch (error) {
    feedback.textContent = error.message + ' 可在工作台重新启动服务。';
  } finally { button.disabled = false; }
};
$('desktopRecover').onclick = async () => {
  if (!confirm('恢复会备份损坏设置，关闭写入和桌面权限，并暂停操作。没有旧设置备份时使用仅本机模式。继续？')) return;
  const button = $('desktopRecover');
  button.disabled = true;
  try {
    const response = await fetch('/desktop/recover-settings',{method:'POST'}).then(r => r.json());
    if (!response.ok) throw Error(response.error || '恢复未完成。');
    await desktopShow(true);
    $('desktopCheckResult').textContent = '已恢复为只读、暂停状态。请启动本地桥，确认工作区后再恢复运行。';
  } catch (error) { $('desktopCheckResult').textContent = error.message; }
  finally { button.disabled = false; }
};
$('desktopDiagnostic').onclick = async () => {
  const info = await fetch('/desktop/environment').then(r => r.json());
  const status = await apiFetch('/api/status').then(r => r.json()).catch(() => ({}));
  const issues = status.runtimeProblems || {};
  const safe = [
    (info.product || '本地桥') + ' __VERSION__',
    '配置：' + (info.settingsDamaged ? '损坏或不可读' : info.configured ? '已安装' : '未安装'),
    '服务：' + (status.ok ? '本机可用' : '本机不可达'),
    '工作区：' + (status.workspaceProblem ? '不可用' : status.ok ? '可访问' : '待检查'),
    '异常：' + ([issues.project && '任务存储', issues.oauth && '授权写盘', issues.tunnel && '临时通道'].filter(Boolean).join('、') || '暂无运行异常分类'),
    '启动：' + (info.startupProblem || '暂无启动失败分类')
  ].join('\\n');
  $('desktopDiagnosticText').textContent = safe;
  $('desktopDiagnosticText').hidden = false;
  $('desktopDiagnosticCopy').hidden = false;
};
$('desktopDiagnosticCopy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('desktopDiagnosticText').textContent);
    $('desktopCheckResult').textContent = '已复制脱敏诊断。';
  } catch {
    $('desktopCheckResult').textContent = '无法写入剪贴板，请手动选中并复制诊断。';
  }
};
$('desktopHomeBtn').onclick = () => desktopShow(false);
$('desktopSetupBtn').onclick = () => desktopShow(true);
$('desktopCheckBtn').onclick = () => desktopShow(true, true);
const desktopInstall = $('desktopToolInstall');
if (desktopInstall) desktopInstall.onclick = async () => {
  await desktopShow(true);
  $('desktopComponent').hidden = false;
  $('desktopComponent').scrollIntoView({block:'nearest'});
  $('desktopDownload').focus();
};
$('desktopDownload').onclick = async () => {
  const reply = await fetch('/desktop/windows-mcp-download', {method:'POST'}).then(r => r.json());
  $('desktopComponentResult').textContent = reply.ok ? '已打开发行页。安装后回来重新检测。' : reply.error;
};
$('desktopRecheck').onclick = async () => {
  if (!confirm('重新检测需要重启本地桥，当前工具调用可能中断。继续？')) return;
  const result = await apiFetch('/api/restart', {method:'POST'}).then(r => r.json());
  if (!result.ok) { $('desktopComponentResult').textContent = result.error || '无法重启本地桥。'; return; }
  $('desktopComponentResult').textContent = '正在重启并检测…';
  for (let i = 0; i < 14; i++) {
    await new Promise(resolve => setTimeout(resolve, 850));
    const state = await apiFetch('/api/status').then(r => r.json()).catch(() => ({}));
    if (!state.ok) continue;
    $('desktopComponentResult').textContent = state.desktop.available ? '检测成功。回工作台可展开桌面工具。' : '仍未检测到组件。请确认 windows-mcp.exe 已加入桥的启动路径。';
    await loadStatus();
    return;
  }
  $('desktopComponentResult').textContent = '本地桥还没恢复。请运行环境体检。';
};
$('desktopChoose').onclick = async () => {
  const result = await fetch('/desktop/choose', {method:'POST'}).then(r => r.json());
  if (!result.ok) { $('desktopEnvironment').textContent = result.error; return; }
  await desktopShow(true, true);
  await Promise.all([loadStatus(), loadAudit(), loadSnapshots(), loadMemory()]);
};
$('desktopStart').onclick = async () => {
  const result = await fetch('/desktop/start', {method:'POST'}).then(r => r.json());
  $('desktopEnvironment').textContent = result.ok ? '正在启动。几秒后可点「开始体检」确认。' : result.error;
};
$('setupConnection').onchange = () => $('setupOrigin').hidden = $('setupConnection').value !== 'existing';
$('setupFolder').onclick = async () => {
  const item = await fetch('/desktop/choose', {method:'POST'}).then(r => r.json());
  if (item.path) $('setupWorkspace').value = item.path;
};
const setupPlan = () => {
  const select = $('setupConnection').value;
  return {
    workspace: $('setupWorkspace').value.trim(),
    write: $('setupWrite').checked || $('setupCommands').checked || $('setupDesktop').checked || $('setupPython').checked,
    commands: $('setupCommands').checked || $('setupDesktop').checked || $('setupPython').checked,
    python: $('setupPython').checked, desktop: $('setupDesktop').checked,
    connection: select, origin: select === 'existing' ? $('setupOrigin').value.trim() : '',
    autostart: $('setupAutostart').checked
  };
};
const setupRequest = (mode, plan) => fetch('/desktop/install', {
  method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({mode, plan})
}).then(r => r.json());
const homeStart = $('homeStart');
if (homeStart) {
  const updateStart = async () => {
    const info = await fetch('/desktop/environment').then(r => r.json());
    if (!info.configured) { homeStart.hidden = true; return; }
    const status = await apiFetch('/api/status').then(r => r.json());
    homeStart.hidden = !!status.ok;
  };
  homeStart.onclick = async () => {
    homeStart.disabled = true;
    try {
      const result = await fetch('/desktop/start', {method:'POST'}).then(r => r.json());
      showMsg(result.ok ? '正在启动本地桥…' : result.error, !result.ok);
      if (result.ok) {
        for (let attempt = 0; attempt < 110; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 650));
          const check = await apiFetch('/api/status').then(r => r.json());
          if (check.ok) {
            if (!settingsReady) applyLoadedStatus(check);
            else renderWorkspaceState(check);
            showMsg(check.workspaceProblem?.message || '本地桥已启动。', !!check.workspaceProblem);
            return;
          }
          const state = await fetch('/desktop/environment').then(r => r.json());
          if (state.startupProblem) { showMsg(state.startupProblem, true); return; }
        }
        showMsg('本地桥暂未启动。请到「安装与配置」运行体检。', true);
      }
    } finally { homeStart.disabled = false; }
  };
  updateStart().catch(() => {});
  setInterval(() => updateStart().catch(() => {}), 6000);
}
async function checkSetup(first) {
  $('setupApply').disabled = true;
  $('setupRequirements').textContent = '正在体检，请稍等…';
  try {
    const answer = await setupRequest('preview', first ? null : setupPlan());
    if (!answer.ok) { $('setupRequirements').textContent = answer.error; return; }
    const missing = [];
    if (!answer.found.node) missing.push('Node.js');
    if (!answer.found.existingDependencies) missing.push('本地桥的基础组件');
    $('setupApply').textContent = !answer.found.existingDependencies ? '补齐基础组件' : '按勾选安装';
    if ($('setupPython').checked && !answer.found.python) missing.push('Python');
    if ($('setupDesktop').checked && !answer.found.desktop) missing.push('Windows 桌面组件');
    if ($('setupConnection').value === 'quick' && !answer.found.cloudflared) missing.push('临时 HTTPS 组件');
    $('setupRequirements').textContent = missing.length
      ? '需要安装：' + missing.join('、') + '。已安装且兼容的组件会直接复用。'
      : '体检通过。已选功能的运行环境齐全。';
    if (first && !missing.length) {
      const ready = await setupRequest('reuse');
      if (!ready.ok) { $('setupRequirements').textContent = ready.error; return; }
      await desktopShow(false);
      await loadStatus();
    }
  } catch (error) { $('setupRequirements').textContent = '体检未完成。请重试。'; }
  finally { $('setupApply').disabled = false; }
}
$('setupCancel').onclick = async () => {
  const result = await fetch('/desktop/cancel-install',{method:'POST'}).then(r => r.json());
  $('setupRequirements').textContent = result.ok ? '正在中止安装…' : result.error;
};
$('setupApply').onclick = async () => {
  const plan = setupPlan();
  if (plan.desktop && !confirm('桌面操作可访问当前 Windows 用户能访问的文件和应用。确定准备这个功能？')) return;
  $('setupApply').disabled = true;
  $('setupCancel').hidden = false;
  $('setupRequirements').textContent = '正在准备所选组件，完成后会返回工作台。';
  try {
    const result = await setupRequest('apply', plan);
    if (!result.ok) { $('setupRequirements').textContent = result.error; return; }
    await desktopShow(false);
    await loadStatus();
    showMsg('配置成功。服务未运行时可在工作台启动。');
  } catch (error) { $('setupRequirements').textContent = '安装中断。请再做一次体检。'; }
  finally { $('setupApply').disabled = false; $('setupCancel').hidden = true; }
};
fetch('/desktop/environment').then(r => r.json()).then(async info => {
  if (info.firstSetup && !info.configured) {
    await desktopShow(true);
    $('setupRequirements').textContent = '正在检查这台电脑，确定哪些组件需要安装。';
    await checkSetup(true);
  }
}).catch(() => {});
setInterval(() => {
  if ($('desktopHome').hidden) return;
  fetch('/desktop/route').then(r => r.json()).then(info => {
    $('liveRoute').textContent = info.result || info.error || '公网检测失败';
  }).catch(() => { $('liveRoute').textContent = '公网检测失败'; });
}, 30000);
</script>
</body>""")
Path(sys.argv[1]).write_text(page.replace("__VERSION__", version), encoding="utf-8")
