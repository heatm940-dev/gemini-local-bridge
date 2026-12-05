// 演示夹具：造工作区 + 快照 + 记忆 + 审计记录，起一个控制台，返回 { url, cleanup }。
// 抽出来是因为截图脚本和审计脚本都要用，且必须同进程起服务——
// 分两个后台任务跑会互相失联（后台进程被回收后 Chrome 只拍到 ERR_CONNECTION_REFUSED）。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startConsoleServer } from '../src/console.mjs';
import { createSnapshotStore } from '../src/snapshots.mjs';
import { createMemoryStore, createMemoryTools } from '../src/memory.mjs';
import { createPreviewService } from '../src/preview.mjs';
import { createAuditLogger } from '../src/audit.mjs';
import { loadSettings, getWorkspaceProblem } from '../src/settings.mjs';
import { checkedPath, protectStateDirectory } from '../src/security.mjs';
import { PRODUCT_NAME } from '../src/version.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function startDemoConsole() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'glb-demo-'));
  const workspace = path.join(tmpRoot, 'demo-workspace');
  const stateDir = path.join(tmpRoot, '.state');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({
    workspace, permissionMode: 'workspace', approvalMode: 'auto',
  }));

  const settings = await loadSettings(stateDir, projectRoot);
  protectStateDirectory(settings, stateDir, await fs.realpath(stateDir));
  const getSettings = () => settings;
  const audit = createAuditLogger(stateDir);

  const snapshots = await createSnapshotStore({ stateDir, getSettings });
  for (const name of ['README.md', 'src/server.mjs', 'config/app.yaml', 'docs/说明.md']) {
    const full = path.join(workspace, name);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, 'v0');
    await snapshots.capture(full, 'edit_file');
    await fs.writeFile(full, 'v1 content');
  }
  await snapshots.capture(path.join(workspace, 'new-file.txt'), 'write_file');

  const memStore = await createMemoryStore({ stateDir, getSettings });
  const memory = createMemoryTools({ store: memStore, source: 'gemini' });
  memStore.saveItem({ project: 'demo', key: 'build-command', content: 'npm run build && npm test', tags: ['build'] });
  memStore.saveItem({ project: 'demo', key: 'user-preference-editor', content: '偏好 VS Code，缩进 2 空格，不自动加分号', tags: ['pref'] });
  memStore.saveItem({ project: 'demo', key: 'api-endpoint', content: '后端 http://127.0.0.1:8080，鉴权走 Bearer token', tags: ['api'] });
  memStore.saveCheckpoint({ project: 'childwear-xhs', goal: '补齐 Gemini 免费版缺失的三项能力', nextStep: '接线并端到端验证', notes: '三模块已就绪' });
  memStore.saveCheckpoint({ project: 'demo', goal: '重构任务调度模块', nextStep: '先补单测再动 worker', notes: '' });

  for (const [tool, outcome, ok] of [
    ['write_file', 'OK', true], ['edit_file', 'OK', true], ['view_image', 'OK', true],
    ['memory_save', 'OK', true], ['read_file', 'PRIVATE_BRIDGE_STATE', false],
  ]) audit.record({ tool, args: {}, outcome, ok, durationMs: 12 });

  const preview = createPreviewService({ resolvePath: input => checkedPath(input, getSettings()) });

  const srv = await startConsoleServer({
    port: 0,
    nativeKey: null,
    product: PRODUCT_NAME,
    getSettings,
    checkWorkspace: async () => getWorkspaceProblem(settings, projectRoot),
    getRuntimeProblems: () => ({ project: '', oauth: '', tunnel: '', snapshots: '', memory: '' }),
    updateSettings: async patch => ({ ...settings, ...patch }),
    getBridgePort: () => 3135,
    activeUrl: 'http://127.0.0.1:3135/mcp',
    activePrefix: '',
    configuredOrigin: '',
    configuredConnection: 'existing',
    temporaryOrigin: '',
    getOwnerToken: () => 'demo-owner-token-not-real',
    getDesktopStatus: () => ({ available: false, reason: 'optional/not-installed' }),
    audit, memory, snapshots, preview,
    resolvePath: input => checkedPath(input, getSettings()),
  });
  await audit.flush();

  return {
    url: `http://127.0.0.1:${srv.port}/`,
    port: srv.port,
    workspace,
    stateDir,
    async cleanup() {
      await new Promise(r => (srv.server ? srv.server.close(r) : r()));
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// 起一个 Chrome 并返回 { send, close }
export async function openChrome({ width = 1280, height = 900, profileParent } = {}) {
  const { spawn } = await import('node:child_process');
  const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const cdpPort = 9400 + Math.floor(Math.random() * 50);
  const profile = path.join(profileParent || os.tmpdir(), 'chrome-' + Date.now());

  const chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--window-size=${width},${height}`,
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let wsUrl = null;
  for (let i = 0; i < 80 && !wsUrl; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json());
      const p = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (p) wsUrl = p.webSocketDebuggerUrl;
    } catch {}
    if (!wsUrl) await sleep(250);
  }
  if (!wsUrl) throw new Error('CDP 未就绪');

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0; const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data); const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });

  return {
    send,
    async goto(url, waitMs = 2800) {
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await send('Page.navigate', { url });
      await sleep(waitMs);
    },
    async evaluate(expression) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    },
    async close() {
      ws.close();
      chrome.kill();
      await sleep(300);
      await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}