// 启动真实服务，打控制台 /api/* 端点，确认面板数据能出来。
// 跑法：node test/verify-console-api.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOmniBridge } from '../src/server.mjs';
import { createSnapshotStore } from '../src/snapshots.mjs';
import { createMemoryStore } from '../src/memory.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'glb-console-'));
const workspace = path.join(tmpRoot, 'ws');
const stateDir = path.join(tmpRoot, 'state');
await fs.mkdir(workspace, { recursive: true });
await fs.mkdir(stateDir, { recursive: true });
await fs.writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({
  workspace, permissionMode: 'workspace', approvalMode: 'auto',
}));

// 先直接写几条数据，模拟「AI 已经用过一阵子」
const settings = JSON.parse(await fs.readFile(path.join(stateDir, 'settings.json'), 'utf8'));
const getSettings = () => ({ ...settings, snapshotEnabled: true, memoryEnabled: true,
  snapshotKeepPerFile: 20, snapshotMaxTotalMb: 512, memoryMaxItems: 2000 });
const seedSnap = await createSnapshotStore({ stateDir, getSettings });
await seedSnap.capture(path.join(workspace, 'will-be-edited.txt'), 'write_file'); // 不存在 → existed=0
await fs.writeFile(path.join(workspace, 'will-be-edited.txt'), 'content v1');
await seedSnap.capture(path.join(workspace, 'will-be-edited.txt'), 'edit_file');
seedSnap.close();
const seedMem = await createMemoryStore({ stateDir, getSettings });
seedMem.saveItem({ project: 'demo', key: 'stack', content: 'Node 22 + Express 5', tags: ['env'] });
seedMem.saveCheckpoint({ project: 'demo', goal: '验证控制台 API', nextStep: '跑一遍端点', notes: 'n' });
seedMem.close();

const bridge = await startOmniBridge({
  projectRoot, stateDir, bridgePort: 0, consolePort: 0,
  enableDesktop: false, customApprove: async () => 'approved',
});

const consoleBase = 'http://127.0.0.1:' + bridge.consolePort;
const key = process.platform === 'win32'
  ? (await fs.readFile(path.join(stateDir, 'native-client.key'), 'utf8')).trim()
  : /const session = '([a-f0-9]+)'/.exec(await fetch(consoleBase).then(r => r.text()))[1];
const api = (p, opt = {}) => fetch(consoleBase + p, {
  ...opt, headers: { 'Content-Type': 'application/json', 'X-Console-Session': key, ...(opt.headers || {}) },
}).then(r => r.json());

let n = 0;
const ok = l => { n += 1; console.log('  ok  ' + l); };

try {
  const status = await api('/api/status');
  assert.equal(status.ok, true);
  assert.equal(status.memorySummary.totalItems >= 1, true, '状态栏应报出记忆条数');
  assert.equal(status.memorySummary.totalCheckpoints >= 1, true, '状态栏应报出断点数');
  assert.equal(status.runtimeProblems.snapshots, '', '快照不应报错：' + status.runtimeProblems.snapshots);
  assert.equal(status.runtimeProblems.memory, '', '记忆不应报错：' + status.runtimeProblems.memory);
  ok('/api/status 带出记忆计数与无错误运行时状态');

  const snaps = await api('/api/snapshots?limit=10');
  assert.equal(snaps.ok, true);
  assert.equal(snaps.snapshots.length, 2);
  assert.ok(snaps.stats.count === 2 && snaps.stats.maxTotalMb > 0);
  assert.equal(snaps.snapshots.find(s => s.tool === 'write_file').existed, false);
  ok('/api/snapshots 返回列表与统计');

  const mem = await api('/api/memory?limit=10');
  assert.equal(mem.ok, true);
  assert.equal(mem.items.length, 1);
  assert.equal(mem.checkpoints.length, 1);
  ok('/api/memory 返回条目与断点');

  const hit = await api('/api/memory/search?q=Express');
  assert.equal(hit.ok, true);
  assert.equal(hit.hits, 1);
  ok('/api/memory/search 命中内容');

  const miss = await api('/api/memory/search?q=%25');
  assert.equal(miss.hits, 0, '通配符必须被转义，不能全表命中');
  ok('/api/memory/search 转义 % 通配符');

  const del = await api('/api/memory/delete', { method: 'POST', body: JSON.stringify({ project: 'demo', key: 'stack' }) });
  assert.equal(del.deleted, 1);
  const afterDel = await api('/api/memory?limit=10');
  assert.equal(afterDel.items.length, 0);
  ok('/api/memory/delete 生效');

  // 用过期/伪造的 session 头必须 403
  const denied = await fetch(consoleBase + '/api/snapshots', { headers: { 'X-Console-Session': 'x'.repeat(key.length) } });
  assert.equal(denied.status, 403);
  ok('错误 session 头被拒');

  // 记忆/断点的时间是 UTC ISO 串，前端必须按本机时区渲染。
  // 早期用 slice(0,19) 直接截串，在 +08:00 上整整差 8 小时，和同页快照面板互相打架。
  const html = await fs.readFile(path.join(projectRoot, 'src', 'console.html'), 'utf8');
  assert.ok(!/\.updatedAt[^\n]{0,40}slice\(0,\s*19\)/.test(html), 'updatedAt 不能用 slice(0,19) 截 UTC 串');
  assert.ok(/function fmtLocal\(/.test(html), '必须存在本机时区格式化函数');
  assert.ok(/fmtLocal\(c\.updatedAt\)/.test(html) && /fmtLocal\(i\.updatedAt\)/.test(html),
    '断点与记忆两处时间都要走 fmtLocal');
  ok('记忆时间按本机时区渲染（不截 UTC 串）');

  // 审计日志里应能看到 rollback / memory_delete 这类控制台动作
  const audit = await api('/api/audit?limit=30');
  assert.ok(audit.entries.some(e => e.tool === 'console.memory_delete'), '删除记忆必须留审计');
  ok('控制台动作写入审计日志');

  console.log(`\nCONSOLE_API_VERIFY_PASS (${n} checks)`);
} finally {
  await bridge.close().catch(() => {});
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}