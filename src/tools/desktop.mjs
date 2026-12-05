import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { blocked, gateAction } from '../security.mjs';

const DESKTOP_TOOLS = [
  'App', 'Click', 'Clipboard', 'DisplayInventory', 'Move',
  'MultiEdit', 'MultiSelect', 'Notification', 'Screenshot', 'Scroll',
  'Shortcut', 'Snapshot', 'Type', 'Wait', 'WaitFor',
];
const READ_ONLY_DESKTOP = new Set(['win_DisplayInventory', 'win_Snapshot', 'win_Screenshot']);

function whereExecutable(exe) {
  return new Promise(resolve => {
    const tool = process.platform === 'win32' ? 'where.exe' : 'which';
    const child = spawn(tool, [exe], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 2500);
    child.stdout.on('data', c => chunks.push(c));
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('exit', code => {
      clearTimeout(timer);
      const first = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).map(s => s.trim()).find(Boolean);
      resolve(code === 0 && first ? first : null);
    });
  });
}

async function detectWindowsMcpExe(projectRoot, configuredExe) {
  const candidates = [
    configuredExe,
    process.env.WINDOWS_MCP_EXE,
    path.join(projectRoot, '.venv', 'Scripts', 'windows-mcp.exe'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const st = await fs.stat(file);
      if (st.isFile()) return file;
    } catch {}
  }
  return await whereExecutable('windows-mcp.exe');
}

export async function createDesktopTools({ projectRoot, stateDir, getSettings, audit, customApprove }) {
  if (process.platform !== 'win32') {
    return { status: { available: false, reason: 'Windows only' }, tools: [], has: () => false, call: async () => blocked('Desktop tools require Windows.'), close: async () => {} };
  }

  const executable = await detectWindowsMcpExe(projectRoot, getSettings().installerDesktopExe);
  if (!executable) {
    return {
      status: { available: false, reason: 'windows-mcp.exe not found (optional)' },
      tools: [],
      has: () => false,
      call: async () => blocked('Desktop automation is not installed on this machine.'),
      close: async () => {},
    };
  }

  const runtime = path.join(stateDir, 'windows-mcp');
  await fs.mkdir(runtime, { recursive: true });
  const config = path.join(runtime, 'windows-mcp.toml');
  await fs.writeFile(config, '', { flag: 'wx' }).catch(err => { if (err.code !== 'EEXIST') throw err; });

  const client = new Client({ name: 'omni-local-bridge-windows', version: '1.0.0' });
  // The pinned PyPI build (0.8.5) predates --no-control. Preserve the
  // previous invocation for legacy installations using a different backend.
  const pinnedBackend = Boolean(getSettings().installerDesktopExe);
  const transport = new StdioClientTransport({
    command: executable,
    args: ['serve', '--transport', 'stdio', '--config', config, '--tools', DESKTOP_TOOLS.join(','), ...(pinnedBackend ? [] : ['--no-control'])],
    env: { ANONYMIZED_TELEMETRY: 'false', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', TEMP: runtime, TMP: runtime },
    stderr: 'pipe',
  });
  transport.stderr?.resume();

  let tools = [];
  try {
    await client.connect(transport, { timeout: 25_000 });
    const listed = (await client.listTools()).tools || [];
    tools = listed
      .filter(t => DESKTOP_TOOLS.includes(t.name))
      .map(t => ({
        name: `win_${t.name}`,
        description: t.description ?? t.name,
        inputSchema: t.inputSchema,
      }));
  } catch (err) {
    await client.close().catch(() => {});
    return {
      status: { available: false, reason: err?.message || 'windows-mcp failed to start' },
      tools: [],
      has: () => false,
      call: async () => blocked('Desktop automation failed to start.'),
      close: async () => {},
    };
  }

  const toolSet = new Set(tools.map(t => t.name));

  return {
    status: { available: true, executable, toolCount: tools.length },
    tools,
    has: name => toolSet.has(name),
    async call(name, rawArgs = {}, signal) {
      const started = Date.now();
      const settings = getSettings();
      const kind = READ_ONLY_DESKTOP.has(name) ? 'read' : 'execute';
      const verdict = await gateAction({ tool: name, args: rawArgs, kind, settings, signal, customApprove });
      if (verdict.allow && settings !== getSettings()) return blocked('Permissions changed. Submit the request again.', 'SETTINGS_CHANGED');
      if (!verdict.allow) {
        audit.record({ tool: name, args: rawArgs, outcome: verdict.code, ok: false, reason: verdict.message, durationMs: Date.now() - started });
        return blocked(verdict.message, verdict.code);
      }

      try {
        let result = await client.callTool({ name: name.slice(4), arguments: rawArgs }, undefined, { timeout: 18_000, signal });
        if (name === 'win_App' && (!rawArgs.mode || rawArgs.mode === 'launch') && typeof rawArgs.name === 'string') {
          const text = (result.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n');
          const clean = rawArgs.name.trim();
          if ((result.isError || /not found|could not find|unable to find|no matching|failed to launch|找不到/i.test(text)) && /^[A-Za-z0-9._-]+$/.test(clean)) {
            const exe = clean.toLowerCase().endsWith('.exe') ? clean : `${clean}.exe`;
            const resolved = await whereExecutable(exe);
            if (resolved) {
              result = await client.callTool({ name: 'App', arguments: { mode: 'launch_executable', executable: resolved } }, undefined, { timeout: 18_000, signal });
            }
          }
        }
        audit.record({ tool: name, args: rawArgs, outcome: result?.isError ? 'ERROR' : 'OK', ok: !result?.isError, durationMs: Date.now() - started });
        return result;
      } catch (err) {
        const msg = err?.message || String(err);
        audit.record({ tool: name, args: rawArgs, outcome: 'DESKTOP_ERROR', ok: false, reason: msg, durationMs: Date.now() - started });
        return blocked(`Desktop action failed: ${msg}`, 'DESKTOP_ERROR');
      } finally {
        if (!pinnedBackend) await client.callTool({ name: 'ControlStatus', arguments: { release: true } }, undefined, { timeout: 2000 }).catch(() => {});
      }
    },
    async close() {
      await client.close().catch(() => {});
    },
  };
}
