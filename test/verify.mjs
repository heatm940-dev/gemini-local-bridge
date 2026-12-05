import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOmniBridge } from '../src/server.mjs';
import { defaultSettings, normalizeSettings } from '../src/settings.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaults = defaultSettings(projectRoot);
for (const [saved, expected] of [
  [{}, ['readonly', 'prompt']],
  [{ approvalMode: 'auto' }, ['readonly', 'prompt']],
  [{ permissionMode: 'unknown', approvalMode: 'auto' }, ['readonly', 'prompt']],
  [{ permissionMode: 'workspace' }, ['workspace', 'prompt']],
  [{ permissionMode: 'workspace', approvalMode: 'unknown' }, ['workspace', 'prompt']],
  [{ permissionMode: 'workspace', approvalMode: 'auto' }, ['workspace', 'auto']],
  [{ permissionMode: 'full', approvalMode: 'prompt' }, ['full', 'prompt']],
]) {
  const resolved = normalizeSettings(saved, defaults);
  assert.deepEqual([resolved.permissionMode, resolved.approvalMode], expected);
}
console.log('PERMISSION_DEFAULTS_PASS');

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-local-bridge-verify-'));
// Simulate existing settings from a version that accepted an overly broad workspace.
const workspace = path.join(tmpRoot, 'synthetic-private-workspace');
const stateDir = path.join(workspace, 'private-runtime');
const privateSample = path.join(stateDir, 'marker.txt');
await fs.mkdir(stateDir, { recursive: true });
await fs.writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({ workspace, permissionMode: 'workspace' }));
await fs.writeFile(privateSample, 'private-runtime-synthetic-marker');

const bridge = await startOmniBridge({
  projectRoot,
  stateDir,
  bridgePort: 0,
  consolePort: 0,
  enableDesktop: false,
  customApprove: async () => 'approved',
});

const base = 'http://127.0.0.1:' + bridge.bridgePort;
try {
  const okReg = await fetch(base + '/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'ok', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/gemini-ok'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(okReg.status, 201, 'Own platform callback must pass');

  const badReg = await fetch(base + '/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'bad', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(badReg.status, 400, 'Other platform callback must be rejected');

  const health = await fetch(base + '/health').then(r => r.json());
  assert.equal(health.ok, true);
  const manifest = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(health.version, manifest.version);
  assert.equal(health.tools, 26, 'Expected file, project, command, image, snapshot and memory tools for this edition');
  async function authorizeClient(loopbackRedirect) {

  const reg = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'verify-client',
      redirect_uris: [loopbackRedirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  }).then(r => r.json());

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authParams = new URLSearchParams({
    client_id: reg.client_id,
    redirect_uri: loopbackRedirect,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'omni-local',
    state: 's1',
  });
  const form = await fetch(base + '/authorize?' + authParams);
  assert.equal(form.status, 200);
  const formHtml = await form.text();
  assert.match(formHtml, /Owner 授权密码/);
  assert.ok(!formHtml.includes('synthetic-private-workspace'), 'Public approval page must omit the workspace');
  assert.ok(!formHtml.includes(bridge.ownerToken), 'Public approval page must omit the owner password');
  console.log('AUTHORIZE_PAGE_PRIVACY_PASS');

  const authRes = await fetch(`${base}/authorize`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: loopbackRedirect,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'omni-local',
      state: 's1',
      owner_token: bridge.ownerToken,
    }),
    redirect: 'manual',
  });
  assert.equal(authRes.status, 302);
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const tokRes = await fetch(`${base}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: reg.client_id,
      code,
      grant_type: 'authorization_code',
      code_verifier: verifier,
      redirect_uri: loopbackRedirect,
    }),
  }).then(r => r.json());
  assert.ok(tokRes.access_token, 'Expected access_token');
  return tokRes;

  }

  const auth = await authorizeClient('https://oauth-redirect.googleusercontent.com/r/gemini-ok');
  const client = new Client({ name: 'release-verify', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + auth.access_token } },
    }));
    const names = (await client.listTools()).tools.map(tool => tool.name);
    // 补齐后的能力必须真的在工具清单里
    for (const expected of ['view_image', 'memory_save', 'memory_list', 'memory_search', 'memory_delete',
      'project_checkpoint', 'task_checkpoint', 'delivery_review']) {
      assert.ok(names.includes(expected), `Missing tool: ${expected}`);
    }
    await fs.writeFile(path.join(workspace, '项目.txt'), '交接验收', 'utf8');
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    await call('file_index', { path: '.' });
    const found = await call('file_find', { path: '.', query: '项目.txt' });
    assert.ok(found.matches.some(item => item.path === '项目.txt'));
    const consoleBase = 'http://127.0.0.1:' + bridge.consolePort;
    const consoleKey = process.platform === 'win32'
      ? (await fs.readFile(path.join(stateDir, 'native-client.key'), 'utf8')).trim()
      : /const session = '([a-f0-9]+)'/.exec(await fetch(consoleBase).then(r => r.text()))[1];
    const save = patch => fetch(consoleBase + '/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Console-Session': consoleKey },
      body: JSON.stringify(patch),
    });
    for (const patch of [
      { workspace },
      { workspace: projectRoot },
      { extraDirectories: [path.dirname(projectRoot)] },
      { extraDirectories: [path.join(projectRoot, 'src')] },
      { workspace: stateDir },
    ]) {
      assert.equal((await save(patch)).status, 400);
    }
    assert.equal((await save({ permissionMode: 'full' })).status, 200);
    for (const [name, args] of [
      ['read_file', { path: privateSample }],
      ['write_file', { path: privateSample, content: 'should not write' }],
      ['file_index', { path: stateDir }],
      ['list_files', { path: stateDir }],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, /private/i);
    }
    const listing = await call('list_files', { path: '.' });
    assert.ok(!listing.entries.some(entry => entry.name === 'private-runtime'));
    const search = await call('search_files', { path: '.', query: 'private-runtime-synthetic-marker' });
    assert.equal(search.count, 0);
    const hiddenBatch = await call('run_batch', { steps: [{ read: privateSample }] });
    assert.equal(hiddenBatch.results[0].ok, false);
    assert.equal(await fs.readFile(privateSample, 'utf8'), 'private-runtime-synthetic-marker');
    assert.equal((await save({ permissionMode: 'workspace' })).status, 200);
    assert.equal((await call('read_file', { path: '项目.txt', offset: 0, limit: 256 })).content, '交接验收');
    console.log('PRIVATE_STATE_GUARD_PASS');
    const batch = await call('run_batch', { steps: [{read:'项目.txt'}, {list:'.'}, {read:'missing'}] });
    assert.deepEqual(batch.results.map(item => item.ok), [true, true, false]);
    assert.equal(batch.results[0].content, '交接验收');
  } finally { await client.close(); }
  console.log('GEMINI-LOCAL-BRIDGE_VERIFY_PASS');
} finally {
  await bridge.close().catch(() => {});
  assert.equal(path.dirname(await fs.realpath(tmpRoot)), await fs.realpath(os.tmpdir()));
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
