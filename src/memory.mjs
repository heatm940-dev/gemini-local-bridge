// 跨 AI 共享记忆与项目断点。
// 目标：Gemini 与 ChatGPT 两个桥指向同一个 stateDir 时（或配置了共享目录），
// 两边能读到同一份断点，实现「一个 AI 调研到一半，另一个 AI 接着干」。
// 数据用 node:sqlite 落盘，单文件，方便备份和拷到另一台机器。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_CONTENT = 20000;
const MAX_ITEMS = 2000;

const now = () => new Date().toISOString();
const clip = (text, n) => String(text ?? '').slice(0, n);

export async function createMemoryStore({ stateDir, getSettings }) {
  await fs.mkdir(stateDir, { recursive: true });
  const file = path.join(stateDir, 'memory.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS memory_items(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project, key)
    );
    CREATE INDEX IF NOT EXISTS memory_items_updated ON memory_items(updated_at DESC);
    CREATE TABLE IF NOT EXISTS memory_checkpoints(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      next_step TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_checkpoints_updated ON memory_checkpoints(updated_at DESC);
  `);

  const maxItems = () => Math.max(50, Math.min(20000, Number(getSettings()?.memoryMaxItems) || MAX_ITEMS));

  // 同一 project+key 视为同一条，重复保存做 upsert，避免把同一事实存成十几份。
  function saveItem({ project = '', key, content, tags = [], source = '' }) {
    if (!key || !String(key).trim()) throw new Error('memory key 不能为空。');
    if (content === undefined || content === null) throw new Error('memory content 不能为空。');
    const at = now();
    const p = clip(project, 200);
    const k = clip(key, 200);
    const body = clip(content, MAX_CONTENT);
    const tagText = Array.isArray(tags) ? tags.map(t => clip(t, 40)).filter(Boolean).join(',') : clip(tags, 200);
    const existing = db.prepare('SELECT id, created_at FROM memory_items WHERE project=? AND key=?').get(p, k);
    if (existing) {
      db.prepare('UPDATE memory_items SET content=?, tags=?, source=?, updated_at=? WHERE id=?')
        .run(body, tagText, clip(source, 60), at, existing.id);
      return { id: existing.id, project: p, key: k, updated: true, at };
    }
    const id = randomUUID();
    db.prepare('INSERT INTO memory_items(id,project,key,content,tags,source,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, p, k, body, tagText, clip(source, 60), at, at);
    prune();
    return { id, project: p, key: k, updated: false, at };
  }

  function prune() {
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_items').get()?.n || 0);
    const limit = maxItems();
    if (total <= limit) return;
    const extra = db.prepare('SELECT id FROM memory_items ORDER BY updated_at ASC LIMIT ?').all(total - limit);
    for (const row of extra) db.prepare('DELETE FROM memory_items WHERE id=?').run(row.id);
  }

  function saveCheckpoint({ project, goal = '', nextStep = '', notes = '', source = '' }) {
    if (!project || !String(project).trim()) throw new Error('checkpoint 需要 project。');
    const at = now();
    const p = clip(project, 200);
    const existing = db.prepare('SELECT id FROM memory_checkpoints WHERE project=?').get(p);
    if (existing) {
      db.prepare('UPDATE memory_checkpoints SET goal=?, next_step=?, notes=?, source=?, updated_at=? WHERE id=?')
        .run(clip(goal, 4000), clip(nextStep, 2000), clip(notes, 20000), clip(source, 60), at, existing.id);
      return { id: existing.id, project: p, updated: true, at };
    }
    const id = randomUUID();
    db.prepare('INSERT INTO memory_checkpoints(id,project,goal,next_step,notes,source,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, p, clip(goal, 4000), clip(nextStep, 2000), clip(notes, 20000), clip(source, 60), at, at);
    return { id, project: p, updated: false, at };
  }

  function list({ limit = 30, project = '' } = {}) {
    const n = Math.max(1, Math.min(200, Number(limit) || 30));
    const p = String(project || '').trim();
    const items = (p
      ? db.prepare('SELECT * FROM memory_items WHERE project=? ORDER BY updated_at DESC LIMIT ?').all(p, n)
      : db.prepare('SELECT * FROM memory_items ORDER BY updated_at DESC LIMIT ?').all(n)
    ).map(row => ({
      id: row.id, project: row.project, key: row.key, content: row.content,
      tags: row.tags ? row.tags.split(',') : [], source: row.source,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }));
    const checkpoints = (p
      ? db.prepare('SELECT * FROM memory_checkpoints WHERE project=? ORDER BY updated_at DESC LIMIT ?').all(p, n)
      : db.prepare('SELECT * FROM memory_checkpoints ORDER BY updated_at DESC LIMIT ?').all(n)
    ).map(row => ({
      id: row.id, project: row.project, goal: row.goal, nextStep: row.next_step,
      notes: row.notes, source: row.source, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
    const totalItems = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_items').get()?.n || 0);
    const totalCheckpoints = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_checkpoints').get()?.n || 0);
    return { items, checkpoints, totalItems, totalCheckpoints };
  }

  // LIKE 搜索：够用且不引第三方依赖；特殊字符做 ESCAPE 处理，避免 % / _ 被当通配符。
  function search({ query, limit = 20, project = '' } = {}) {
    const q = String(query || '').trim();
    if (!q) return { query: q, items: [], checkpoints: [], hits: 0 };
    const like = '%' + q.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    const p = String(project || '').trim();
    const itemSql = `SELECT * FROM memory_items WHERE (key LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR project LIKE ? ESCAPE '\\')`
      + (p ? ' AND project=?' : '') + ' ORDER BY updated_at DESC LIMIT ?';
    const itemArgs = p ? [like, like, like, like, p, n] : [like, like, like, like, n];
    const cpSql = `SELECT * FROM memory_checkpoints WHERE (project LIKE ? ESCAPE '\\' OR goal LIKE ? ESCAPE '\\' OR next_step LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')`
      + (p ? ' AND project=?' : '') + ' ORDER BY updated_at DESC LIMIT ?';
    const cpArgs = p ? [like, like, like, like, p, n] : [like, like, like, like, n];
    const items = db.prepare(itemSql).all(...itemArgs).map(row => ({
      id: row.id, project: row.project, key: row.key, content: row.content,
      tags: row.tags ? row.tags.split(',') : [], source: row.source, updatedAt: row.updated_at,
    }));
    const checkpoints = db.prepare(cpSql).all(...cpArgs).map(row => ({
      id: row.id, project: row.project, goal: row.goal, nextStep: row.next_step,
      notes: row.notes, source: row.source, updatedAt: row.updated_at,
    }));
    return { query: q, items, checkpoints, hits: items.length + checkpoints.length };
  }

  function remove({ id, project = '', key = '' } = {}) {
    if (id) {
      const a = db.prepare('DELETE FROM memory_items WHERE id=?').run(id).changes;
      const b = db.prepare('DELETE FROM memory_checkpoints WHERE id=?').run(id).changes;
      return { deleted: Number(a) + Number(b) };
    }
    if (key) {
      const p = String(project || '');
      const a = db.prepare('DELETE FROM memory_items WHERE project=? AND key=?').run(p, key).changes;
      return { deleted: Number(a) };
    }
    throw new Error('删除需要 id 或 key。');
  }

  return { saveItem, saveCheckpoint, list, search, remove, close: () => db.close() };
}

// 工具层：把 store 包成 MCP tool 定义。source 用来区分是哪个平台写进来的。
export function createMemoryTools({ store, source }) {
  const tools = [
    {
      name: 'memory_save',
      description: 'Save or update one long-lived fact / preference / decision in the local shared memory. Same project+key overwrites. Visible to every AI client connected to this bridge.',
      inputSchema: { type: 'object', properties: {
        key: { type: 'string', description: 'Stable identifier, e.g. "build-command" or "user-preference-editor".' },
        content: { type: 'string' },
        project: { type: 'string', default: '' },
        tags: { type: 'array', items: { type: 'string' } },
      }, required: ['key', 'content'], additionalProperties: false },
      kind: 'write',
      run({ key, content, project = '', tags = [] }) {
        const result = store.saveItem({ project, key, content, tags, source });
        return { content: [{ type: 'text', text: JSON.stringify({ ...result, source }, null, 2) }] };
      },
    },
    {
      name: 'memory_list',
      description: 'List recent shared memory items and project checkpoints written by any connected AI client.',
      inputSchema: { type: 'object', properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 30 },
        project: { type: 'string', default: '' },
      }, additionalProperties: false },
      kind: 'read',
      run({ limit = 30, project = '' }) {
        const data = store.list({ limit, project });
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      },
    },
    {
      name: 'memory_search',
      description: 'Full-text search across shared memory items and checkpoints by keyword.',
      inputSchema: { type: 'object', properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        project: { type: 'string', default: '' },
      }, required: ['query'], additionalProperties: false },
      kind: 'read',
      run({ query, limit = 20, project = '' }) {
        return { content: [{ type: 'text', text: JSON.stringify(store.search({ query, limit, project }), null, 2) }] };
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete one shared memory item or checkpoint by id, or one item by project+key.',
      inputSchema: { type: 'object', properties: {
        id: { type: 'string' },
        project: { type: 'string' },
        key: { type: 'string' },
      }, additionalProperties: false },
      kind: 'write',
      run(args) {
        return { content: [{ type: 'text', text: JSON.stringify(store.remove(args), null, 2) }] };
      },
    },
    {
      name: 'project_checkpoint',
      description: 'Write the current project progress handoff (goal, next step, notes) so another AI client can resume this work without re-reading everything.',
      inputSchema: { type: 'object', properties: {
        project: { type: 'string' },
        goal: { type: 'string' },
        nextStep: { type: 'string' },
        notes: { type: 'string' },
      }, required: ['project'], additionalProperties: false },
      kind: 'write',
      run({ project, goal = '', nextStep = '', notes = '' }) {
        const result = store.saveCheckpoint({ project, goal, nextStep, notes, source });
        return { content: [{ type: 'text', text: JSON.stringify({ ...result, source }, null, 2) }] };
      },
    },
  ];
  const byName = new Map(tools.map(t => [t.name, t]));
  return {
    tools,
    has: name => byName.has(name),
    listAll: (limit, project = '') => store.list({ limit: limit ?? 30, project }),
    search: args => store.search(args),
    remove: args => store.remove(args),
    async call(name, args) {
      const tool = byName.get(name);
      if (!tool) throw new Error('Unknown memory tool: ' + name);
      return tool.run(args ?? {});
    },
    close: () => store.close(),
  };
}