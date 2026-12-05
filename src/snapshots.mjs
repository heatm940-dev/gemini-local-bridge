// 文件编辑历史快照：write_file / edit_file 动盘之前先把原样存一份，控制台可一键恢复。
// 设计取舍：
//  · 存原始字节而不是文本 diff —— 恢复要保证字节级一致，换行符/编码不能变。
//  · 新建文件的快照记 existed=0，恢复动作就是删掉该文件（否则回滚会留下一个本该不存在的文件）。
//  · 回滚本身也先拍一张快照，回滚可再撤销。
//  · 超限（单文件 32MB）只记元数据不存内容，并标记不可回滚，避免把状态目录撑爆。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const DEFAULT_KEEP_PER_FILE = 20;
const DEFAULT_MAX_TOTAL_MB = 512;

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const normalizeKey = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

export async function createSnapshotStore({ stateDir, getSettings }) {
  const blobDir = path.join(stateDir, 'snapshots');
  await fs.mkdir(blobDir, { recursive: true });
  const db = new DatabaseSync(path.join(stateDir, 'snapshots.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS snapshots(
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      tool TEXT NOT NULL,
      target_path TEXT NOT NULL,
      target_key TEXT NOT NULL,
      existed INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      sha256 TEXT,
      blob TEXT,
      restorable INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS snapshots_at ON snapshots(at DESC);
    CREATE INDEX IF NOT EXISTS snapshots_target ON snapshots(target_key, at DESC);
  `);

  const keepPerFile = () => Math.max(1, Math.min(200, Number(getSettings()?.snapshotKeepPerFile) || DEFAULT_KEEP_PER_FILE));
  const maxTotalBytes = () => Math.max(16, Math.min(8192, Number(getSettings()?.snapshotMaxTotalMb) || DEFAULT_MAX_TOTAL_MB)) * 1024 * 1024;

  function rows(sql, ...params) {
    return db.prepare(sql).all(...params);
  }

  // 按「每文件保留条数」+「全局总字节」两个水位裁剪，先删最老的 blob 再删行。
  function prune() {
    const perFile = keepPerFile();
    const stale = rows(`
      SELECT id, blob FROM snapshots WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY target_key ORDER BY at DESC) AS rn FROM snapshots
        ) WHERE rn > ?
      )`, perFile);
    for (const row of stale) {
      if (row.blob) db.prepare('DELETE FROM snapshots WHERE id=?').run(row.id);
      else db.prepare('DELETE FROM snapshots WHERE id=?').run(row.id);
    }

    let total = Number(rows('SELECT COALESCE(SUM(bytes),0) AS n FROM snapshots')[0]?.n || 0);
    if (total <= maxTotalBytes()) return;
    const oldest = rows('SELECT id, bytes, blob FROM snapshots ORDER BY at ASC');
    for (const row of oldest) {
      if (total <= maxTotalBytes()) break;
      db.prepare('DELETE FROM snapshots WHERE id=?').run(row.id);
      total -= Number(row.bytes) || 0;
      if (row.blob) void fs.unlink(path.join(blobDir, row.blob)).catch(() => {});
    }
  }

  async function capture(targetPath, tool) {
    if (getSettings()?.snapshotEnabled === false) return null;
    const id = randomUUID();
    const at = new Date().toISOString();
    const key = normalizeKey(targetPath);
    let existed = 1;
    let bytes = Buffer.alloc(0);
    let restorable = 1;
    let note = '';
    let blob = null;

    try {
      const stat = await fs.lstat(targetPath);
      if (!stat.isFile()) return null; // 只对普通文件拍快照
      bytes = await fs.readFile(targetPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      existed = 0;
      note = '新建文件：恢复即删除';
    }

    if (existed === 1) {
      if (bytes.length > MAX_BLOB_BYTES) {
        restorable = 0;
        note = `超过 ${Math.round(MAX_BLOB_BYTES / 1048576)}MB，仅记录元数据`;
      } else {
        blob = id + '.bin';
        await fs.writeFile(path.join(blobDir, blob), bytes);
      }
    }

    db.prepare(`INSERT INTO snapshots(id,at,tool,target_path,target_key,existed,bytes,sha256,blob,restorable,note)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, at, tool, targetPath, key, existed, bytes.length,
      existed === 1 ? sha256(bytes) : null, blob, restorable, note,
    );
    prune();
    return { id, at, tool, targetPath, existed: Boolean(existed), bytes: bytes.length, restorable: Boolean(restorable), note };
  }

  function list(limit = 30) {
    const n = Math.max(1, Math.min(500, Number(limit) || 30));
    return rows(`SELECT id,at,tool,target_path,existed,bytes,sha256,restorable,note
      FROM snapshots ORDER BY at DESC LIMIT ?`, n).map(row => ({
      id: row.id,
      at: row.at,
      tool: row.tool,
      targetPath: row.target_path,
      existed: Boolean(row.existed),
      bytes: row.bytes,
      sha256: row.sha256,
      restorable: Boolean(row.restorable),
      note: row.note,
    }));
  }

  function stats() {
    const row = rows('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS total FROM snapshots')[0] || {};
    return { count: Number(row.n) || 0, totalBytes: Number(row.total) || 0, keepPerFile: keepPerFile(), maxTotalMb: Math.round(maxTotalBytes() / 1048576) };
  }

  // 恢复：先给当前内容再拍一张快照（回滚可撤销），再原子写回原字节。
  async function rollback(id, { resolvePath } = {}) {
    const row = db.prepare('SELECT * FROM snapshots WHERE id=?').get(id);
    if (!row) throw Object.assign(new Error('Snapshot not found.'), { code: 'SNAPSHOT_NOT_FOUND' });
    if (!row.restorable) throw Object.assign(new Error(`该快照不可恢复：${row.note || '内容未保存'}`), { code: 'SNAPSHOT_NOT_RESTORABLE' });

    const target = resolvePath ? await resolvePath(row.target_path) : row.target_path;

    if (row.existed) {
      const blobFile = path.join(blobDir, row.blob);
      const bytes = await fs.readFile(blobFile);
      if (sha256(bytes) !== row.sha256) {
        throw Object.assign(new Error('快照内容校验失败，文件可能被外部改动。'), { code: 'SNAPSHOT_CORRUPT' });
      }
      await capture(target, 'rollback');
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, target);
      return { id, targetPath: target, action: 'restored', bytes: bytes.length, at: row.at };
    }

    // 原本不存在 → 恢复 = 删除
    await capture(target, 'rollback').catch(() => null);
    await fs.unlink(target).catch(err => { if (err.code !== 'ENOENT') throw err; });
    return { id, targetPath: target, action: 'deleted', bytes: 0, at: row.at };
  }

  return { capture, list, rollback, stats, close: () => db.close() };
}