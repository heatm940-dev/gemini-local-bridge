import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { blocked, checkedPath, gateAction } from '../security.mjs';

function resolvePythonExecutable() {
  if (process.env.OMNI_PYTHON_EXE) return process.env.OMNI_PYTHON_EXE;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function buildCommandInvocation(engine, command, pythonExe) {
  if (engine === 'node') {
    return { exe: process.execPath, args: ['-e', command] };
  }
  if (engine === 'python') {
    return { exe: pythonExe || resolvePythonExecutable(), args: ['-X', 'utf8', '-E', '-u', '-c', command] };
  }
  const ps = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const wrapped = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    '$ProgressPreference = "SilentlyContinue"',
    '$ErrorActionPreference = "Stop"',
    '$global:LASTEXITCODE = 0',
    command,
    'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
  ].join('\n');
  return {
    exe: ps,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')],
  };
}

function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

export function createCommandTools({ getSettings, audit, customApprove, redact }) {
  const jobs = new Map();
  const maxStoredJobs = 50;
  // redact 由 server.mjs 注入；没有注入时退化成恒等函数，不影响原有行为
  const scrub = typeof redact === 'function' ? redact : text => text;

  function pruneFinishedJobs() {
    if (jobs.size <= maxStoredJobs) return;
    for (const [id, job] of jobs.entries()) {
      if (job.status !== 'running') {
        jobs.delete(id);
        if (jobs.size <= maxStoredJobs) break;
      }
    }
  }

  function spawnJob({ engine, command, cwd, timeoutSec }) {
    if (getSettings().emergencyPaused || getSettings().permissionMode === 'readonly') throw new Error("Command permission changed");
    const { exe, args } = buildCommandInvocation(engine, command, getSettings().installerPythonExe);
    const id = randomUUID();
    const job = {
      id,
      engine,
      cwd,
      status: 'running',
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      child: null,
      pid: null,
    };

    const child = spawn(exe, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
      },
    });
    job.child = child;
    job.pid = child.pid ?? null;
    jobs.set(id, job);
    pruneFinishedJobs();

    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    const maxChars = 256 * 1024;
    const append = (key, text) => {
      if (!text || job[key].length >= maxChars) return;
      job[key] += text.slice(0, maxChars - job[key].length);
    };

    child.stdout.on('data', chunk => append('stdout', outDec.write(chunk)));
    child.stderr.on('data', chunk => append('stderr', errDec.write(chunk)));

    const timer = setTimeout(() => {
      if (job.status === 'running') {
        job.timedOut = true;
        killProcessTree(child);
      }
    }, timeoutSec * 1000);

    job.done = new Promise(resolve => {
      child.once('error', err => {
        clearTimeout(timer);
        append('stderr', err.message);
        job.status = 'failed';
        job.exitCode = -1;
        job.endedAt = new Date().toISOString();
        job.child = null;
        resolve(job);
      });
      child.once('close', code => {
        clearTimeout(timer);
        append('stdout', outDec.end());
        append('stderr', errDec.end());
        job.exitCode = code;
        job.status = job.stoppedByUser ? 'stopped' : job.timedOut ? 'timed_out' : code === 0 ? 'completed' : 'failed';
        job.endedAt = new Date().toISOString();
        job.child = null;
        resolve(job);
      });
    });

    return job;
  }

  const tools = [
    {
      name: 'run_command',
      description: 'Run a foreground command using powershell, python, or node with UTF-8 encoding enabled.',
      inputSchema: {
        type: 'object',
        properties: {
          engine: { type: 'string', enum: ['powershell', 'python', 'node'] },
          command: { type: 'string' },
          cwd: { type: 'string', default: '.' },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: 600 },
        },
        required: ['engine', 'command'],
        additionalProperties: false,
      },
      kind: 'execute',
      schema: z.object({
        engine: z.enum(['powershell', 'python', 'node']),
        command: z.string().min(1).max(64000),
        cwd: z.string().default('.'),
        timeoutSeconds: z.number().int().min(1).max(600).optional(),
      }).strict(),
      async run({ engine, command, cwd, timeoutSeconds }, signal) {
        const settings = getSettings();
        const resolvedCwd = await checkedPath(cwd, settings);
        const st = await fs.stat(resolvedCwd);
        if (!st.isDirectory()) throw new Error('cwd must be an existing directory.');
        const timeout = timeoutSeconds ?? settings.commandTimeoutSec ?? 65;
        const job = spawnJob({ engine, command, cwd: resolvedCwd, timeoutSec: timeout });
        // 网页端断开（用户关标签页 / 连接超时）时 res 触发 close → AbortController.abort()。
        // 原实现只在超时那一刻杀进程，断线后会一直挂到 timeout 秒，白占 CPU 且留下无人认领的子进程。
        let aborted = false;
        const onAbort = () => {
          if (job.status !== 'running' || !job.child) return;
          aborted = true;
          job.stoppedByUser = true;
          killProcessTree(job.child);
        };
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
          await job.done;
        } finally {
          signal?.removeEventListener?.('abort', onAbort);
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              id: job.id,
              engine: job.engine,
              cwd: job.cwd,
              status: job.status,
              exitCode: job.exitCode,
              timedOut: job.timedOut,
              callerDisconnected: aborted,
              stdout: scrub(job.stdout),
              stderr: scrub(job.stderr),
            }, null, 2),
          }],
        };
      },
    },
    {
      name: 'start_process',
      description: 'Start a managed background process (powershell, python, or node) and return its process ID immediately.',
      inputSchema: {
        type: 'object',
        properties: {
          engine: { type: 'string', enum: ['powershell', 'python', 'node'] },
          command: { type: 'string' },
          cwd: { type: 'string', default: '.' },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600, default: 600 },
        },
        required: ['engine', 'command'],
        additionalProperties: false,
      },
      kind: 'execute',
      schema: z.object({
        engine: z.enum(['powershell', 'python', 'node']),
        command: z.string().min(1).max(64000),
        cwd: z.string().default('.'),
        timeoutSeconds: z.number().int().min(1).max(3600).default(600),
      }).strict(),
      async run({ engine, command, cwd, timeoutSeconds }) {
        const resolvedCwd = await checkedPath(cwd, getSettings());
        const job = spawnJob({ engine, command, cwd: resolvedCwd, timeoutSec: timeoutSeconds });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ id: job.id, pid: job.pid, engine: job.engine, cwd: job.cwd, status: job.status, startedAt: job.startedAt }, null, 2),
          }],
        };
      },
    },
    {
      name: 'list_processes',
      description: 'List active and recent managed processes.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      kind: 'read',
      schema: z.object({}).strict(),
      async run() {
        const list = [...jobs.values()].reverse().slice(0, 30).map(j => ({
          id: j.id,
          pid: j.pid,
          engine: j.engine,
          status: j.status,
          startedAt: j.startedAt,
          endedAt: j.endedAt,
          exitCode: j.exitCode,
          timedOut: j.timedOut,
        }));
        return { content: [{ type: 'text', text: JSON.stringify({ processes: list }, null, 2) }] };
      },
    },
    {
      name: 'read_process',
      description: 'Read stdout, stderr, and status of a managed process by ID.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          stdoutOffset: { type: 'integer', minimum: 0, default: 0 },
          stderrOffset: { type: 'integer', minimum: 0, default: 0 },
        },
        required: ['id'],
        additionalProperties: false,
      },
      kind: 'read',
      schema: z.object({
        id: z.string().uuid(),
        stdoutOffset: z.number().int().min(0).default(0),
        stderrOffset: z.number().int().min(0).default(0),
      }).strict(),
      async run({ id, stdoutOffset, stderrOffset }) {
        const job = jobs.get(id);
        if (!job) return blocked(`Unknown process ID: ${id}`, 'PROCESS_NOT_FOUND');
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              id: job.id,
              status: job.status,
              exitCode: job.exitCode,
              timedOut: job.timedOut,
              stdout: scrub(job.stdout.slice(stdoutOffset, stdoutOffset + 20000)),
              stderr: scrub(job.stderr.slice(stderrOffset, stderrOffset + 20000)),
              nextStdoutOffset: job.stdout.length,
              nextStderrOffset: job.stderr.length,
            }, null, 2),
          }],
        };
      },
    },
    {
      name: 'stop_process',
      description: 'Terminate a running managed process by ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      kind: 'execute',
      schema: z.object({ id: z.string().uuid() }).strict(),
      async run({ id }) {
        const job = jobs.get(id);
        if (!job) return blocked(`Unknown process ID: ${id}`, 'PROCESS_NOT_FOUND');
        if (job.status === 'running' && job.child) {
          job.stoppedByUser = true;
          killProcessTree(job.child);
          await job.done;
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ id: job.id, status: job.status, exitCode: job.exitCode }, null, 2) }],
        };
      },
    },
  ];

  const byName = new Map(tools.map(t => [t.name, t]));
  return {
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    has: name => byName.has(name),
    async call(name, rawArgs, signal) {
      const started = Date.now();
      const tool = byName.get(name);
      if (!tool) return blocked(`Unknown command tool: ${name}`);
      const settings = getSettings();
      const verdict = await gateAction({ tool: name, args: rawArgs, kind: tool.kind, settings, signal, customApprove });
      if (verdict.allow && settings !== getSettings()) return blocked('Permissions changed. Submit the request again.', 'SETTINGS_CHANGED');
      if (!verdict.allow) {
        audit.record({ tool: name, args: rawArgs, outcome: verdict.code, ok: false, reason: verdict.message, durationMs: Date.now() - started });
        return blocked(verdict.message, verdict.code);
      }
      try {
        const parsed = tool.schema.parse(rawArgs ?? {});
        const res = await tool.run(parsed, signal);
        audit.record({ tool: name, args: parsed, outcome: res.isError ? 'ERROR' : 'OK', ok: !res.isError, durationMs: Date.now() - started });
        return res;
      } catch (err) {
        const msg = err?.message || String(err);
        audit.record({ tool: name, args: rawArgs, outcome: err?.code || 'ERROR', ok: false, reason: msg, durationMs: Date.now() - started });
        return blocked(msg, err?.code || 'COMMAND_ERROR');
      }
    },
    async close() {
      for (const job of jobs.values()) {
        if (job.status === 'running' && job.child) {
          job.stoppedByUser = true;
          killProcessTree(job.child);
        }
      }
      await Promise.all([...jobs.values()].map(job => job.done));
    },
  };
}
