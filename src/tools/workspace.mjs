import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { blocked, checkedPath, gateAction, isPrivatePath } from '../security.mjs';
import { PRODUCT_NAME, PRODUCT_VERSION } from '../version.mjs';

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

export function createWorkspaceTools({ getSettings, checkWorkspace, audit, customApprove, getDesktopStatus, snapshots, projectTools, preview, getPreviewOrigin }) {
  const tools = [
    {
      name: 'local_status',
      description: 'Inspect bridge status, active permission mode, workspace root, and available optional capabilities.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      kind: 'read',
      schema: z.object({}).strict(),
      async run() {
        const s = getSettings();
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              name: PRODUCT_NAME,
              version: PRODUCT_VERSION,
              permissionMode: s.permissionMode,
              approvalMode: s.approvalMode,
              emergencyPaused: s.emergencyPaused,
              workspace: s.workspace,
              workspaceProblem: await checkWorkspace(),
              extraDirectories: s.extraDirectories,
              desktopAutomation: getDesktopStatus(),
              // 新增能力在 local_status 里自报，AI 能据此判断该不该调 view_image / memory_*
              capabilities: {
                snapshots: Boolean(snapshots),
                imagePreview: Boolean(preview),
                sharedMemory: Boolean(projectTools),
              },
            }, null, 2),
          }],
        };
      },
    },
    {
      name: 'list_files',
      description: 'List files and subdirectories inside the workspace or an allowed directory.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (defaults to ".").' },
          maxEntries: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
        },
        additionalProperties: false,
      },
      kind: 'read',
      schema: z.object({
        path: z.string().default('.'),
        maxEntries: z.number().int().min(1).max(500).default(200),
      }).strict(),
      async run({ path: inputPath, maxEntries }) {
        const target = await checkedPath(inputPath, getSettings());
        const settings = getSettings();
        const entries = (await fs.readdir(target, { withFileTypes: true }))
          .filter(entry => !isPrivatePath(path.join(target, entry.name), settings));
        const list = entries.slice(0, maxEntries).map(e => ({
          name: e.name,
          type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
        }));
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ path: target, total: entries.length, truncated: entries.length > maxEntries, entries: list }, null, 2),
          }],
        };
      },
    },
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file with offset/limit pagination and SHA-256 checksum.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 64000, default: 16000 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      kind: 'read',
      schema: z.object({
        path: z.string().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(64000).default(16000),
      }).strict(),
      async run({ path: inputPath, offset, limit }) {
        const target = await checkedPath(inputPath, getSettings());
        const full = await fs.readFile(target, 'utf8');
        const slice = full.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              path: target,
              sha256: sha256(full),
              totalChars: full.length,
              offset,
              returnedChars: slice.length,
              hasMore: nextOffset < full.length,
              nextOffset: nextOffset < full.length ? nextOffset : null,
              content: slice,
            }, null, 2),
          }],
        };
      },
    },
    {
      name: 'view_image',
      description: 'Preview an image file (PNG/JPEG/WebP/GIF/BMP, verified by magic bytes, max 8 MiB). Returns MCP image content when the client accepts it, and always returns a loopback preview URL that works even when the client drops image content.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          maxWidth: { type: 'integer', minimum: 64, maximum: 4096, default: 1280 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      kind: 'read',
      schema: z.object({
        path: z.string().min(1),
        maxWidth: z.number().int().min(64).max(4096).default(1280),
      }).strict(),
      async run({ path: inputPath, maxWidth }) {
        if (!preview) throw new Error('Image preview is unavailable because the console server is disabled.');
        const loaded = await preview.read(inputPath);
        const issued = preview.issueToken(loaded);
        const origin = getPreviewOrigin?.() || '';
        const meta = {
          path: loaded.file,
          mimeType: loaded.mimeType,
          bytes: loaded.size,
          maxWidth,
          // 没有内置解码器，返回的是原图；这里如实说明，不要让模型以为拿到的是缩放图
          resized: false,
          previewUrl: origin ? `${origin}/preview/${issued.token}` : null,
          expiresAt: issued.expiresAt,
          note: origin
            ? 'Open previewUrl in a local browser to look at the image. The link is loopback-only, single use, and expires in 5 minutes.'
            : 'No console server is running, so only the image content is available.',
        };
        return {
          content: [
            { type: 'image', mimeType: loaded.mimeType, data: loaded.bytes.toString('base64') },
            { type: 'text', text: JSON.stringify(meta, null, 2) },
          ],
        };
      },
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 text file inside an allowed directory.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      kind: 'write',
      schema: z.object({
        path: z.string().min(1),
        content: z.string(),
      }).strict(),
      async run({ path: inputPath, content }) {
        const target = await checkedPath(inputPath, getSettings(), { creating: true });
        await snapshots?.capture(target, 'write_file');
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, content, 'utf8');
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ path: target, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256(content), saved: true }, null, 2),
          }],
        };
      },
    },
    {
      name: 'edit_file',
      description: 'Replace an exact target snippet in an existing UTF-8 text file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
          replaceAll: { type: 'boolean', default: false },
        },
        required: ['path', 'target', 'replacement'],
        additionalProperties: false,
      },
      kind: 'write',
      schema: z.object({
        path: z.string().min(1),
        target: z.string().min(1),
        replacement: z.string(),
        replaceAll: z.boolean().default(false),
      }).strict(),
      async run({ path: inputPath, target: needle, replacement, replaceAll }) {
        const target = await checkedPath(inputPath, getSettings());
        const before = await fs.readFile(target, 'utf8');
        const parts = before.split(needle);
        if (parts.length === 1) {
          return blocked(`Target text was not found in ${target}`, 'EDIT_TARGET_NOT_FOUND');
        }
        if (!replaceAll && parts.length > 2) {
          return blocked(`Target text matched ${parts.length - 1} times; set replaceAll=true or provide more context.`, 'EDIT_TARGET_AMBIGUOUS');
        }
        const after = replaceAll ? parts.join(replacement) : before.replace(needle, () => replacement);
        await snapshots?.capture(target, 'edit_file');
        await fs.writeFile(target, after, 'utf8');
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ path: target, replacements: replaceAll ? parts.length - 1 : 1, sha256: sha256(after), saved: true }, null, 2),
          }],
        };
      },
    },
    {
      name: 'search_files',
      description: 'Search text or regex across files inside a directory.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          path: { type: 'string', default: '.' },
          maxResults: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      kind: 'read',
      schema: z.object({
        query: z.string().min(1),
        path: z.string().default('.'),
        maxResults: z.number().int().min(1).max(200).default(50),
      }).strict(),
      async run({ query, path: inputPath, maxResults }) {
        const settings = getSettings();
        const root = await checkedPath(inputPath, settings);
        const matches = [];
        const skipDirs = new Set(['node_modules', '.git', '.venv', '.state', 'dist']);

        async function walk(dir) {
          if (matches.length >= maxResults) return;
          const entries = await fs.readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (matches.length >= maxResults) break;
            const full = path.join(dir, entry.name);
            if (isPrivatePath(full, settings)) continue;
            if (entry.isDirectory()) {
              if (!skipDirs.has(entry.name)) await walk(full);
              continue;
            }
            if (!entry.isFile()) continue;
            const st = await fs.lstat(full);
            if (st.nlink !== 1 || st.isSymbolicLink() || st.size > 1024 * 1024) continue;
            const readable = await checkedPath(full, settings).catch(() => null);
            if (!readable) continue;
            const text = await fs.readFile(readable, 'utf8').catch(() => null);
            if (text === null) continue;
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].includes(query)) {
                matches.push({ file: path.relative(root, full) || entry.name, line: i + 1, text: lines[i].slice(0, 220) });
                if (matches.length >= maxResults) break;
              }
            }
          }
        }
        await walk(root);
        return {
          content: [{ type: 'text', text: JSON.stringify({ root, query, count: matches.length, matches }, null, 2) }],
        };
      },
    },
  ];

  tools.push(...projectTools.tools);
  for (const name of ['run_batch', 'run_steps']) {
    const step = z.union([z.object({ read: z.string().min(1) }).strict(), z.object({ list: z.string().min(1) }).strict()]);
    const schema = z.object({ steps: z.array(step).min(1).max(16) }).strict();
    tools.push({ name, description: 'Read or list up to 16 workspace paths in order, with a result per step.', kind: 'read', schema,
      inputSchema: z.toJSONSchema(schema, { target: 'draft-07', io: 'input' }),
      async run({ steps }) {
        const results = [];
        for (const step of steps) {
          const listing = step.list !== undefined;
          const selected = byName.get(listing ? 'list_files' : 'read_file');
          try {
            if (getSettings().emergencyPaused) throw new Error('Bridge paused');
            const args = listing ? { path: step.list, maxEntries: 50 } : { path: step.read, limit: 4000 };
            const result = await selected.run(selected.schema.parse(args));
            results.push({ ok: true, ...JSON.parse(result.content[0].text) });
          } catch (error) { results.push({ ok: false, error: error.message }); }
        }
        return { content: [{ type: 'text', text: JSON.stringify({ results }) }] };
      }
    });
  }

  const byName = new Map(tools.map(t => [t.name, t]));
  return {
    tools: tools.map(({ name, description, inputSchema, kind }) => ({ name, description, inputSchema, annotations: { readOnlyHint: kind === 'read' } })),
    has: name => byName.has(name),
    async call(name, rawArgs, signal) {
      const started = Date.now();
      const tool = byName.get(name);
      if (!tool) return blocked(`Unknown tool: ${name}`);
      const settings = getSettings();
      const verdict = await gateAction({ tool: name, args: rawArgs, kind: tool.kind, settings, signal, customApprove });
      if (verdict.allow && settings !== getSettings()) return blocked('Permissions changed. Submit the request again.', 'SETTINGS_CHANGED');
      if (!verdict.allow) {
        audit.record({ tool: name, args: rawArgs, outcome: verdict.code, ok: false, reason: verdict.message, durationMs: Date.now() - started });
        return blocked(verdict.message, verdict.code);
      }
      try {
        const parsed = tool.schema.parse(rawArgs ?? {});
        let res;
        if (name === 'write_file' || name === 'edit_file') {
          res = await projectTools.store.withArtifactWriteLock(async () => {
            if (getSettings() !== settings || settings.emergencyPaused) throw new Error('Permissions changed; retry the request.');
            const file = await checkedPath(parsed.path, getSettings(), { creating: name === 'write_file' });
            if (await projectTools.store.protectionAtPath(file)) throw new Error('Protected project artifact: choose a new path.');
            return tool.run(parsed);
          });
        } else res = await tool.run(parsed);
        audit.record({ tool: name, args: parsed, outcome: res.isError ? 'ERROR' : 'OK', ok: !res.isError, durationMs: Date.now() - started });
        return res;
      } catch (err) {
        const msg = err?.message || String(err);
        audit.record({ tool: name, args: rawArgs, outcome: err?.code || 'ERROR', ok: false, reason: msg, durationMs: Date.now() - started });
        return blocked(msg, err?.code || 'TOOL_ERROR');
      }
    },
  };
}
