// 新增能力的端到端验证：快照回滚 / 跨 AI 共享记忆 / 图片预览双通道 / 命令输出脱敏
// 跑法：node test/verify-capabilities.mjs
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOmniBridge } from '../src/server.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'glb-caps-'));
const workspace = path.join(tmpRoot, 'ws');
const stateDir = path.join(tmpRoot, 'state');
await fs.mkdir(workspace, { recursive: true });
await fs.mkdir(stateDir, { recursive: true });
await fs.writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({
  workspace, permissionMode: 'workspace', approvalMode: 'auto',
}));

let passed = 0;
function ok(label) { passed += 1; console.log(`  ok  ${label}`); }

const bridge = await startOmniBridge({
  projectRoot, stateDir, bridgePort: 0, consolePort: 0,
  enableDesktop: false, customApprove: async () => 'approved',
  // 这个开关默认关闭；测试里打开它，以便同一个进程内同时模拟
  // 「收不了图的 Gemini 连接器」和「能收图的 ChatGPT 连接器」两类客户端。
  allowLoopbackCallback: true,
});
const base = 'http://127.0.0.1:' + bridge.bridgePort;

async function mintToken(redirectUri, clientName) {
  const reg = await fetch(`${base}/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    }),
  }).then(r => r.json());
  assert.ok(reg.client_id, 'register failed: ' + JSON.stringify(reg));
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authRes = await fetch(`${base}/authorize`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: reg.client_id, redirect_uri: redirectUri, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256',
      scope: 'omni-local', state: 's1', owner_token: bridge.ownerToken,
    }),
    redirect: 'manual',
  });
  assert.equal(authRes.status, 302);
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  return fetch(`${base}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: reg.client_id, code, grant_type: 'authorization_code',
      code_verifier: verifier, redirect_uri: redirectUri,
    }),
  }).then(r => r.json());
}

async function connect(token) {
  const client = new Client({ name: 'caps-verify', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));
  return client;
}

function rawCall(client, name, args) {
  return client.callTool({ name, arguments: args });
}
async function call(client, name, args) {
  const r = await rawCall(client, name, args);
  assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
  return JSON.parse(r.content.find(c => c.type === 'text').text);
}

const geminiAuth = await mintToken('https://oauth-redirect.googleusercontent.com/r/x', 'gemini');
const chatgptAuth = await mintToken('http://127.0.0.1:8976/callback', 'chatgpt');
const g = await connect(geminiAuth.access_token);
const c = await connect(chatgptAuth.access_token);

try {
  // ---------- 0. local_status 能力自报 ----------
  const status = await call(g, 'local_status', {});
  assert.equal(status.capabilities.snapshots, true, 'local_status 应自报快照可用');
  assert.equal(status.capabilities.imagePreview, true, 'local_status 应自报图片预览可用');
  assert.equal(status.capabilities.sharedMemory, true, 'local_status 应自报共享记忆可用');
  ok('local_status 自报三项新能力');

  // ---------- 1. 文件编辑历史快照 ----------
  const target = path.join(workspace, 'notes.txt');
  await call(g, 'write_file', { path: 'notes.txt', content: '第一版\n' });
  const snapA = await call(g, 'write_file', { path: 'notes.txt', content: '第二版\n' });
  assert.equal(await fs.readFile(target, 'utf8'), '第二版\n');

  const snapList = await call(g, 'view_image', { path: 'notes.txt' }).catch(() => null);
  assert.equal(snapList, null, '非图片文件必须被 view_image 拒绝');
  ok('view_image 按 magic bytes 拒绝非图片');

  const consoleBase = 'http://127.0.0.1:' + bridge.consolePort;
  const consoleKey = process.platform === 'win32'
    ? (await fs.readFile(path.join(stateDir, 'native-client.key'), 'utf8')).trim()
    : /const session = '([a-f0-9]+)'/.exec(await fetch(consoleBase).then(r => r.text()))[1];
  const api = (p, opt = {}) => fetch(consoleBase + p, {
    ...opt, headers: { 'Content-Type': 'application/json', 'X-Console-Session': consoleKey, ...(opt.headers || {}) },
  });

  const snaps = await api('/api/snapshots?limit=20').then(r => r.json());
  assert.ok(snaps.ok && snaps.snapshots.length >= 2, '应至少有两条写前快照');
  assert.ok(snaps.stats && snaps.stats.count >= 2, 'stats 必须返回');
  const firstWrite = snaps.snapshots.filter(s => s.targetPath === target).pop();
  assert.equal(firstWrite.existed, false, '首次写入应标记为「原本不存在」');
  ok('write_file 自动拍快照，新建文件标记 existed=false');

  const rb1 = await api('/api/rollback', { method: 'POST', body: JSON.stringify({ id: snaps.snapshots[0].id }) }).then(r => r.json());
  assert.ok(rb1.ok, JSON.stringify(rb1));
  assert.equal(await fs.readFile(target, 'utf8'), '第一版\n', '回滚应恢复到第一版');
  ok('控制台回滚按字节恢复上一版本');

  const snaps2 = await api('/api/snapshots?limit=5').then(r => r.json());
  assert.ok(snaps2.snapshots[0].tool === 'rollback', '回滚本身要再拍一张快照，保证可撤销');
  const rb2 = await api('/api/rollback', { method: 'POST', body: JSON.stringify({ id: snaps2.snapshots[0].id }) }).then(r => r.json());
  assert.ok(rb2.ok);
  assert.equal(await fs.readFile(target, 'utf8'), '第二版\n', '撤销回滚应回到第二版');
  ok('回滚可再撤销（回滚前先拍快照）');

  // 新建文件回滚 = 删除
  await call(g, 'write_file', { path: 'fresh.txt', content: 'x' });
  const freshSnap = (await api('/api/snapshots?limit=5').then(r => r.json())).snapshots
    .find(s => s.targetPath.endsWith('fresh.txt') && s.existed === false);
  const rb3 = await api('/api/rollback', { method: 'POST', body: JSON.stringify({ id: freshSnap.id }) }).then(r => r.json());
  assert.equal(rb3.restored.action, 'deleted');
  await assert.rejects(fs.stat(path.join(workspace, 'fresh.txt')));
  ok('新建文件的快照回滚 = 删除该文件');

  // edit_file 也走快照
  await call(g, 'write_file', { path: 'edit.txt', content: 'alpha beta' });
  await call(g, 'edit_file', { path: 'edit.txt', target: 'beta', replacement: 'gamma' });
  const editSnap = (await api('/api/snapshots?limit=5').then(r => r.json())).snapshots
    .find(s => s.targetPath.endsWith('edit.txt') && s.tool === 'edit_file');
  assert.ok(editSnap, 'edit_file 必须有快照');
  await api('/api/rollback', { method: 'POST', body: JSON.stringify({ id: editSnap.id }) });
  assert.equal(await fs.readFile(path.join(workspace, 'edit.txt'), 'utf8'), 'alpha beta');
  ok('edit_file 快照可恢复原文');

  // ---------- 2. 跨 AI 共享记忆 ----------
  await call(g, 'memory_save', { key: 'build-cmd', content: 'npm run build', project: 'demo', tags: ['build'] });
  const reread = await call(c, 'memory_list', { limit: 10 });
  assert.ok(reread.items.some(i => i.key === 'build-cmd'), 'ChatGPT 端应能读到 Gemini 写入的记忆');
  ok('memory_save 写 → 另一端 memory_list 读到（跨 AI 共享）');

  await call(g, 'project_checkpoint', { project: 'demo', goal: '补齐免费版能力', nextStep: '接线并验证', notes: '三个阶段都已完成' });
  const cpSeenByC = await call(c, 'memory_search', { query: '补齐' });
  assert.ok(cpSeenByC.checkpoints.length >= 1, '断点应可被另一端搜索到');
  ok('project_checkpoint 跨端可搜');

  const memApi = await api('/api/memory?limit=20').then(r => r.json());
  assert.ok(memApi.ok && memApi.items.length >= 1);
  const memSearchApi = await api('/api/memory/search?q=build-cmd').then(r => r.json());
  assert.ok(memSearchApi.hits >= 1);
  ok('控制台 /api/memory 与 /api/memory/search 可用');

  const delApi = await api('/api/memory/delete', { method: 'POST', body: JSON.stringify({ project: 'demo', key: 'build-cmd' }) }).then(r => r.json());
  assert.ok(delApi.ok && delApi.deleted >= 1);
  const afterDel = await call(c, 'memory_list', { limit: 20 });
  assert.ok(!afterDel.items.some(i => i.key === 'build-cmd'), '删除后另一端也不应读到');
  ok('控制台删除记忆后两端同步消失');

  // ---------- 3. 图片预览双通道 ----------
  // 1x1 PNG
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' +
    '0d0a2db40000000049454e44ae426082', 'hex');
  await fs.writeFile(path.join(workspace, 'pic.png'), png);
  await fs.writeFile(path.join(workspace, 'fake.png'), 'not really a png');

  const gImg = await rawCall(g, 'view_image', { path: 'pic.png' });
  assert.ok(!gImg.isError, gImg.content?.[0]?.text);
  assert.ok(!(gImg.content || []).some(i => i.type === 'image'), 'Gemini 连接器（.googleusercontent.com）应被降级掉 image content');
  const gText = gImg.content.find(i => i.type === 'text').text;
  const gUrl = /http:\/\/127\.0\.0\.1:\d+\/preview\/[\w-]+/.exec(gText)?.[0];
  assert.ok(gUrl, '降级后必须给出本机预览链接：' + gText);
  ok('Gemini 端 view_image 降级为预览短链');

  const fetched = await fetch(gUrl);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png);
  ok('预览短链返回原始 PNG 字节');

  const again = await fetch(gUrl);
  assert.equal(again.status, 200, 'TTL 内刷新应还能取到图（浏览器刷新不该丢图）');
  ok('预览短链 TTL 内可重复读取');

  // 计次上限：超过 MAX_HITS_PER_TOKEN 后失效，防止被当图床
  let lastStatus = 200;
  for (let i = 0; i < 20 && lastStatus === 200; i++) {
    lastStatus = (await fetch(gUrl)).status;
  }
  assert.equal(lastStatus, 404, '超过命中次数上限后必须失效');
  ok('预览短链有命中次数上限');

  const cImg = await rawCall(c, 'view_image', { path: 'pic.png' });
  assert.ok((cImg.content || []).some(i => i.type === 'image'), 'ChatGPT 端应直接拿到 image content');
  ok('ChatGPT 端 view_image 直接返回 image content');

  const fakeImg = await rawCall(g, 'view_image', { path: 'fake.png' });
  assert.equal(fakeImg.isError, true, '改扩展名的假图片必须被拒');
  ok('magic bytes 校验拦下伪装的 .png');

  // 非回环 Host 必须拒绝（防止经隧道把预览端口暴露出去）。
  // 注意：Node 的 fetch(undici) 会静默丢弃自定义 Host 头，所以这里必须用 node:http 直发。
  const gImg2 = await rawCall(g, 'view_image', { path: 'pic.png' });
  const gUrl2 = new URL(/http:\/\/127\.0\.0\.1:\d+\/preview\/[\w-]+/
    .exec(gImg2.content.find(i => i.type === 'text').text)[0]);
  const evilStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: gUrl2.port, path: gUrl2.pathname, method: 'GET',
      headers: { Host: 'evil.example.com' },
    }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(evilStatus, 403, '非回环 Host 必须拒绝');
  ok('预览路由只接受回环 Host');

  // ---------- 4. 项目任务工具（原本被裁剪掉的那两个） ----------
  const pj = await call(g, 'project_register', { path: '.', title: 'caps-demo' });
  const pid = (pj.project || pj).id;
  assert.ok(pid, 'project_register 应返回 project_id');
  const ck = await rawCall(g, 'task_checkpoint', {
    project_id: pid, operation_id: randomUUID(),
    title: '补齐能力', objective: '验证 task_checkpoint 与 delivery_review 可用',
    artifacts: ['pic.png'],
  });
  assert.ok(!ck.isError, 'task_checkpoint 应可用：' + (ck.content?.[0]?.text || ''));
  const taskId = JSON.parse(ck.content.find(i => i.type === 'text').text).task.id;
  ok('task_checkpoint 可用（原先被裁剪）');

  const dr = await rawCall(g, 'delivery_review', { project_id: pid, task_id: taskId, preview_image: 'pic.png' });
  assert.ok(!dr.isError, 'delivery_review 应可用：' + (dr.content?.[0]?.text || ''));
  const drTypes = new Set((dr.content || []).map(i => i.type));
  // 这个客户端是 Gemini 口味，所以 image 会被降级成预览链接
  assert.ok(drTypes.has('text'), 'delivery_review 必须有 text 结果');
  assert.ok(!drTypes.has('image'), 'Gemini 端应降级掉 image content');
  const drText = dr.content.filter(i => i.type === 'text').map(i => i.text).join('\n');
  assert.match(drText, /previewUrl|preview\//, '降级后应给预览链接');
  assert.match(drText, /needs_model_review/, 'review 字段必须保留，不能被剥图一起丢掉');
  ok('delivery_review 返回审查结论 + 预览链接（不因剥图丢字段）');

  // ChatGPT 端拿原样 image content，且 review 同样在
  const drC = await rawCall(c, 'delivery_review', { project_id: pid, task_id: taskId, preview_image: 'pic.png' });
  assert.ok(!drC.isError, drC.content?.[0]?.text);
  assert.ok((drC.content || []).some(i => i.type === 'image'), 'ChatGPT 端应直接收到预览图');
  assert.match(drC.content.filter(i => i.type === 'text').map(i => i.text).join('\n'), /needs_model_review/);
  ok('delivery_review 在 ChatGPT 端返回真实图片');

  // ---------- 5. 命令输出脱敏 ----------
  const secretFile = path.join(stateDir, 'owner-password.txt');
  const secret = (await fs.readFile(secretFile, 'utf8')).trim();
  const cmd = await call(g, 'run_command', {
    engine: 'powershell',
    command: `Get-Content -Raw '${secretFile}'`,
  });
  assert.ok(cmd.stdout.length > 0, '应读回内容');
  assert.ok(!cmd.stdout.includes(secret), '凭据必须被打码');
  assert.match(cmd.stdout, /\[REDACTED:/);
  ok('run_command 回显中的 Owner 密码被打码');

  // 中断：长命令 + 主动 abort
  const controller = new AbortController();
  const pending = rawCall(g, 'run_command', { engine: 'powershell', command: 'Start-Sleep -Seconds 30', timeoutSeconds: 60 });
  setTimeout(() => controller.abort(), 300);
  const startedAt = Date.now();
  await g.close().catch(() => {});
  const quick = Date.now() - startedAt;
  assert.ok(quick < 5000, '客户端断开不应阻塞');
  await pending.catch(() => null);
  ok('客户端断开不阻塞调用方');

  console.log(`\nCAPABILITIES_VERIFY_PASS (${passed} checks)`);
} finally {
  await g.close().catch(() => {});
  await c.close().catch(() => {});
  await bridge.close().catch(() => {});
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}