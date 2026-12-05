import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk.toString('utf8');
    if (raw.length > 65536) throw Object.assign(new Error('Request body too large'), { status: 413 });
  }
  return raw ? JSON.parse(raw) : {};
}

export async function startConsoleServer({
  port = 3136,
  host = '127.0.0.1',
  nativeKey,
  product,
  getSettings,
  checkWorkspace,
  getRuntimeProblems,
  updateSettings,
  getBridgePort,
  activeUrl,
  activePrefix,
  configuredOrigin,
  configuredConnection,
  temporaryOrigin,
  getOwnerToken,
  getDesktopStatus,
  audit,
  memory,
  snapshots,
  preview,
  resolvePath,
  onRestart,
  onShutdown,
}) {
  const htmlPath = path.join(here, 'console.html');
  const session = nativeKey || randomBytes(32).toString('hex');
  const startedAt = Date.now();
  let pickingFolder = false;

  const server = http.createServer(async (req, res) => {
    try {
      const reqHost = (req.headers.host || '').split(':')[0].toLowerCase();
      if (reqHost !== '127.0.0.1' && reqHost !== 'localhost') {
        res.writeHead(403);
        res.end('Loopback only');
        return;
      }

      const origin = 'http://' + req.headers.host;
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      // 预览短链故意放在鉴权之前：浏览器直接打开链接时不带 X-Console-Session 头，
      // 这里改成靠不可猜的单次 token 兜（32→24 字节 base64url，5 分钟过期，用过即失效）。
      if (req.method === 'GET' && url.pathname.startsWith('/preview/')) {
        const entry = preview?.take(url.pathname.slice('/preview/'.length));
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('预览链接已过期或已被使用。请让 AI 重新调用 view_image。');
          return;
        }
        res.writeHead(200, {
          'Content-Type': entry.mimeType,
          'Content-Length': String(entry.bytes.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; img-src 'self'",
          'Content-Disposition': 'inline; filename="' +
            String(entry.file).split(/[\\/]/).pop().replace(/["\\]/g, '_') + '"',
        });
        res.end(entry.bytes);
        return;
      }

      if ((req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] === 'cross-site') {
        return sendJson(res, 403, { error: 'Local console only' });
      }
      res.setHeader('X-Frame-Options', 'DENY');

      if (req.method === 'GET' && url.pathname === '/') {
        if (nativeKey) return sendJson(res, 404, { error: 'Open BridgeClient.exe on Windows.' });
        const html = await fs.readFile(htmlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html.replace('__CONSOLE_SESSION__', session));
        return;
      }

      const provided = Buffer.from(String(req.headers['x-console-session'] || ''));
      const expected = Buffer.from(session);
      if ((nativeKey && (req.headers.origin || req.headers['sec-fetch-site'])) ||
          provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        return sendJson(res, 403, { error: 'Local controller authorization required.' });
      }
      if (req.method === 'POST' && url.pathname === '/api/owner') return sendJson(res, 200, { token: getOwnerToken() });
      if (req.method === 'POST' && url.pathname === '/api/select-folder') {
        if (process.platform !== 'win32') return sendJson(res, 400, { error: '系统目录选择器需要 Windows。' });
        if (pickingFolder) return sendJson(res, 409, { error: '已有目录选择窗口打开。' });
        pickingFolder = true;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'select-folder.ps1')], {
            windowsHide: true, encoding: 'utf8', signal: controller.signal,
          });
          const selected = stdout || null;
          if (selected && (!path.isAbsolute(selected) || !(await fs.stat(selected)).isDirectory())) throw new Error('该目录不可用。');
          return sendJson(res, 200, { path: selected });
        } catch {
          if (!res.destroyed) return sendJson(res, 500, { error: '无法打开或读取系统目录，请确认当前 Windows 桌面可用。' });
          return;
        } finally {
          res.off('close', cancel);
          pickingFolder = false;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const s = getSettings();
        const prefix = s.pathPrefix || '';
        sendJson(res, 200, {
          ok: true,
          product,
          pid: process.pid,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          bridgePort: getBridgePort(),
          consolePort: server.address()?.port ?? port,
          mcpUrl: (configuredOrigin || temporaryOrigin) ? activeUrl : 'http://127.0.0.1:' + getBridgePort() + activePrefix + '/mcp',
          temporaryOrigin: temporaryOrigin || '',
          restartRequired: Boolean(s.publicOrigin !== configuredOrigin || prefix !== activePrefix ||
            (configuredConnection !== undefined && s.installerConnection !== configuredConnection)),
          desktop: getDesktopStatus(),
          memorySummary: {
            totalItems: memory.listAll(1).totalItems,
            totalCheckpoints: memory.listAll(1).totalCheckpoints,
          },
          settings: s,
          workspaceProblem: await checkWorkspace(),
          runtimeProblems: getRuntimeProblems(),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const patch = await readJsonBody(req);
        const next = await updateSettings(patch);
        sendJson(res, 200, { ok: true, settings: next });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/pause') {
        const body = await readJsonBody(req);
        const paused = body.paused !== undefined ? Boolean(body.paused) : !getSettings().emergencyPaused;
        const next = await updateSettings({ emergencyPaused: paused });
        audit.record({
          tool: 'console.pause',
          args: { paused },
          outcome: paused ? 'PAUSED' : 'RESUMED',
          ok: true,
          reason: paused ? 'User enabled emergency pause' : 'User resumed bridge',
        });
        sendJson(res, 200, { ok: true, emergencyPaused: next.emergencyPaused, settings: next });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/audit') {
        const limit = Number(url.searchParams.get('limit')) || 50;
        sendJson(res, 200, { ok: true, entries: audit.recent(limit) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/memory') {
        const limit = Number(url.searchParams.get('limit')) || 30;
        const project = url.searchParams.get('project') || '';
        sendJson(res, 200, { ok: true, ...(memory ? memory.listAll(limit, project) : { items: [], checkpoints: [], totalItems: 0, totalCheckpoints: 0 }) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/memory/search') {
        const query = url.searchParams.get('q') || '';
        if (!memory?.search) return sendJson(res, 200, { ok: true, query, items: [], checkpoints: [], hits: 0 });
        sendJson(res, 200, { ok: true, ...memory.search({
          query,
          limit: Number(url.searchParams.get('limit')) || 20,
          project: url.searchParams.get('project') || '',
        }) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/memory/delete') {
        if (!memory?.remove) return sendJson(res, 404, { ok: false, error: 'Memory disabled' });
        const body = await readJsonBody(req);
        const removed = memory.remove({ id: body.id, key: body.key, project: body.project });
        audit.record({
          tool: 'console.memory_delete',
          args: { id: body.id || null, key: body.key || null, project: body.project || '' },
          outcome: 'MEMORY_DELETE_OK',
          ok: true,
          reason: `Deleted ${removed.deleted} memory record(s)`,
        });
        sendJson(res, 200, { ok: true, ...removed });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/snapshots') {
        const limit = Number(url.searchParams.get('limit')) || 30;
        sendJson(res, 200, { ok: true, snapshots: snapshots ? snapshots.list(limit) : [], stats: snapshots?.stats?.() ?? null });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/rollback') {
        if (!snapshots) return sendJson(res, 404, { ok: false, error: 'Snapshots disabled' });
        const body = await readJsonBody(req);
        // 恢复前必须再过一遍路径围栏：快照里存的是绝对路径，但当前权限模式可能已经收紧
        const restored = await snapshots.rollback(body.id, {
          resolvePath: async target => (resolvePath ? resolvePath(target) : target),
        });
        audit.record({
          tool: 'console.rollback',
          args: { id: body.id, targetPath: restored.targetPath },
          outcome: 'ROLLBACK_OK',
          ok: true,
          reason: `Restored ${restored.targetPath} from ${restored.at}`,
        });
        sendJson(res, 200, { ok: true, restored });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/restart') {
        if (!onRestart) return sendJson(res, 409, { error: 'Restart this embedded instance through its owner.' });
        res.setHeader('Connection', 'close');
        sendJson(res, 200, { ok: true, restarting: true });
        setTimeout(() => onRestart().catch(error => { console.error('Restart failed:', error.message); process.exitCode = 1; }), 80);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        if (!onShutdown) return sendJson(res, 409, { error: 'Shutdown not available for this embedded instance.' });
        res.setHeader('Connection', 'close');
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => void onShutdown(), 80);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, err?.status || 500, { ok: false, error: err?.message || 'Internal error' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  return {
    port: server.address().port,
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
