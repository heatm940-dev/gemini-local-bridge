import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { InvalidGrantError, InvalidRequestError, InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const GEMINI_HOSTS = new Set([
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
]);

export function isAllowedRedirectUri(target, allowLoopback = false, platform = 'both') {
  let url;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash || url.search) return false;
  const isChatGpt = (platform === 'both' || platform === 'chatgpt')
    && url.protocol === 'https:' && url.hostname === 'chatgpt.com' && !url.port
    && (url.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(url.pathname));
  const isGemini = (platform === 'both' || platform === 'gemini')
    && url.protocol === 'https:' && GEMINI_HOSTS.has(url.hostname) && !url.port
    && /^\/(?:r|a)\/[^/]+$/.test(url.pathname);
  const isLoopback = allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/callback';
  return isChatGpt || isGemini || isLoopback;
}

function safeEqualText(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function createOmniOAuthProvider({
  stateDir,
  ownerToken,
  resourceUrl,
  scopes = ['omni-local'],
  platform = 'both',
  getTtlSeconds = () => ({ access: 7 * 86_400, refresh: 7 * 86_400 }),
  allowLoopbackCallback = false,
  getAuthSummary,
}) {
  const storeFile = path.join(stateDir, 'oauth-store.json');
  let store = { clients: {}, tokens: {}, refreshTokens: {} };
  try {
    const parsed = JSON.parse(await fs.readFile(storeFile, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      store = {
        clients: parsed.clients || {},
        tokens: parsed.tokens || {},
        refreshTokens: parsed.refreshTokens || {},
      };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const codes = new Map();
  let saveChain = Promise.resolve();

  let writeProblem = false;
  function transaction(change, afterCommit) {
    const pending = saveChain.then(async () => {
      const next = structuredClone(store);
      const now = Date.now();
      for (const entries of [next.tokens, next.refreshTokens]) {
        for (const [key, grant] of Object.entries(entries)) {
          if (grant.expiresAtMs <= now) delete entries[key];
        }
      }
      const result = change(next);
      const tmp = storeFile + '.' + process.pid + '.tmp';
      try {
        await fs.writeFile(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tmp, storeFile);
      } catch {
        writeProblem = true;
        await fs.unlink(tmp).catch(() => {});
        throw new ServerError('Unable to save authorization on the local bridge. Check storage and retry.');
      }
      store = next;
      writeProblem = false;
      afterCommit?.();
      return result;
    });
    saveChain = pending.catch(() => {});
    return pending;
  }

  function pruneExpiredCodes() {
    for (const [key, code] of codes) {
      if (code.expiresAtMs <= Date.now()) codes.delete(key);
    }
  }

  const clientsStore = {
    async getClient(clientId) {
      return store.clients[clientId] ?? undefined;
    },
    async registerClient(client) {
      for (const uri of client.redirect_uris || []) {
        if (!isAllowedRedirectUri(uri, allowLoopbackCallback, platform)) {
          throw new InvalidRequestError('OAuth redirect_uri is not on the allowed callback list.');
        }
      }
      const clientId = client.client_id || randomBytes(16).toString('hex');
      const fullClient = {
        ...client,
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
      return transaction(next => {
        next.clients[clientId] = fullClient;
        return fullClient;
      });
    },
  };

  function issueTokens(next, { clientId, grantedScopes, resource }) {
    const ttls = getTtlSeconds();
    const now = Date.now();
    const accessToken = randomBytes(32).toString('base64url');
    const refreshToken = randomBytes(32).toString('base64url');
    const accessExpiresIn = Math.max(300, Math.round(ttls.access || 7 * 86_400));
    const refreshExpiresIn = Math.max(300, Math.round(ttls.refresh || 7 * 86_400));
    next.tokens[sha256Hex(accessToken)] = {
      clientId,
      scopes: grantedScopes,
      resource: resource || resourceUrl.href,
      expiresAtMs: now + accessExpiresIn * 1000,
    };
    next.refreshTokens[sha256Hex(refreshToken)] = {
      clientId,
      scopes: grantedScopes,
      resource: resource || resourceUrl.href,
      expiresAtMs: now + refreshExpiresIn * 1000,
    };
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessExpiresIn,
      refresh_token: refreshToken,
      scope: grantedScopes.join(' '),
    };
  }

  function renderAuthorizeForm({ client, params, errorMsg = '' }) {
    const requestedScopes = (params.scopes?.length ? params.scopes : scopes).join(' ');
    const hidden = [
      ['client_id', client.client_id],
      ['redirect_uri', params.redirectUri],
      ['code_challenge', params.codeChallenge],
      ['code_challenge_method', 'S256'],
      ['response_type', 'code'],
      ['scope', requestedScopes],
      ...(params.state ? [['state', params.state]] : []),
      ...(params.resource ? [['resource', params.resource.href]] : []),
    ].map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`).join('\n');

    const summary = typeof getAuthSummary === 'function' ? getAuthSummary() : {};
    const brandName = summary.brandName || 'Gemini Local Bridge';
    const consolePort = summary.consolePort || 3132;
    const permLabelMap = {
      readonly: '只读模式（仅读取、索引与查找）',
      workspace: '工作区模式（仅限授权目录）',
      full: '全盘模式（允许访问本机任意路径）',
    };
    const permLabel = permLabelMap[summary.permissionMode] || summary.permissionMode || '工作区模式';

    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(brandName)} — 授权确认</title>
  <style>
    body{font-family:Inter,"Microsoft YaHei UI",system-ui,-apple-system,sans-serif;background:#f2f4ef;color:#162c2a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
    .card{background:#fffefa;border:1px solid #d7dfd9;border-radius:16px;max-width:480px;width:100%;padding:26px;box-shadow:0 8px 24px rgba(22,54,49,.08)}
    .brand{display:flex;align-items:center;gap:10px;margin-bottom:10px;font-weight:700;font-size:15px;color:#163631}
    .dot{width:10px;height:10px;border-radius:50%;background:#19675b}
    h1{margin:0 0 8px;font-size:21px;color:#162c2a}
    p{margin:0 0 14px;font-size:14px;line-height:1.55;color:#536761}
    .meta{background:#f7faf7;border:1px solid #d7dfd9;border-radius:10px;padding:11px 13px;font-size:12.5px;color:#27443c;margin-bottom:12px;word-break:break-all;line-height:1.6}
    .hint{background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;padding:10px 13px;font-size:12.5px;color:#065f46;margin-bottom:16px;line-height:1.55}
    label{display:block;font-size:13px;font-weight:600;margin-bottom:6px;color:#162c2a}
    input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #c7d4cd;background:#fff;color:#162c2a;font-size:14px;margin-bottom:14px}
    button{width:100%;padding:11px;border:0;border-radius:10px;background:#19675b;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
    button:hover{background:#145349}
    .err{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:10px 12px;border-radius:10px;font-size:13px;margin-bottom:12px}
  </style>
</head>
<body>
  <div class="card">
    <div class="brand"><span class="dot"></span>${escapeHtml(brandName)}</div>
    <h1>授权确认</h1>
    <p>外部 AI 客户端正在请求连接你的本机工作区。请输入控制工作台中的 <strong>Owner 授权密码</strong> 以批准本次连接。</p>
    <div class="meta">
      <div><strong>请求客户端：</strong>${escapeHtml(client.client_name || client.client_id)}</div>
      <div><strong>当前权限：</strong>${escapeHtml(permLabel)}</div>
      <div><strong>回调地址：</strong>${escapeHtml(params.redirectUri)}</div>
    </div>
    <div class="hint">
      <strong>密码去哪拿？</strong>${summary.nativeClient ? '打开 BridgeClient.exe，在「工作台」找到「Owner 授权密码」，点击旁边的「复制」。' : '打开本机管理界面 http://127.0.0.1:' + escapeHtml(consolePort) + '/ 并复制授权密码。'}
    </div>
    ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
    <form method="POST" action="">
      ${hidden}
      <label for="owner_token">Owner 授权密码</label>
      <input id="owner_token" name="owner_token" type="password" autocomplete="current-password" required autofocus />
      <button type="submit">批准连接 (Approve)</button>
    </form>
  </div>
</body>
</html>`;
  }

  return {
    clientsStore,

    async authorize(client, params, res) {
      if (!isAllowedRedirectUri(params.redirectUri, allowLoopbackCallback, platform)) {
        throw new InvalidRequestError('Invalid redirect_uri.');
      }
      const req = res.req;
      const submittedToken = req?.method === 'POST' ? req.body?.owner_token : undefined;
      if (!submittedToken) {
        res.status(200).type('html').send(renderAuthorizeForm({ client, params }));
        return;
      }
      if (!safeEqualText(submittedToken, ownerToken)) {
        if (req?.headers?.accept?.includes('text/html')) {
          res.status(401).type('html').send(renderAuthorizeForm({ client, params, errorMsg: '密码错误，请核对控制工作台中的 Owner 授权密码。' }));
        } else {
          res.status(401).json({ error: 'access_denied', error_description: 'Invalid owner_token' });
        }
        return;
      }

      pruneExpiredCodes();
      const code = randomBytes(24).toString('base64url');
      codes.set(code, {
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        scopes: (params.scopes?.length ? params.scopes : scopes).filter(s => scopes.includes(s)),
        resource: params.resource?.href || resourceUrl.href,
        expiresAtMs: Date.now() + 5 * 60_000,
      });

      const target = new URL(params.redirectUri);
      target.searchParams.set('code', code);
      if (params.state) target.searchParams.set('state', params.state);
      res.redirect(302, target.href);
    },

    async challengeForAuthorizationCode(client, authorizationCode) {
      const entry = codes.get(authorizationCode);
      if (!entry || entry.clientId !== client.client_id || entry.expiresAtMs <= Date.now()) {
        throw new InvalidGrantError('Invalid or expired authorization code.');
      }
      return entry.codeChallenge;
    },

    async exchangeAuthorizationCode(client, authorizationCode, _codeVerifier, redirectUri, resource) {
      return transaction(next => {
        const entry = codes.get(authorizationCode);
        if (!entry || entry.clientId !== client.client_id || entry.expiresAtMs <= Date.now()) {
          throw new InvalidGrantError('Invalid or expired authorization code.');
        }
        if (redirectUri && redirectUri !== entry.redirectUri) {
          throw new InvalidGrantError('redirect_uri mismatch.');
        }
        return issueTokens(next, {
          clientId: client.client_id,
          grantedScopes: entry.scopes.length ? entry.scopes : scopes,
          resource: resource?.href || entry.resource,
        });
      }, () => codes.delete(authorizationCode));
    },

    async exchangeRefreshToken(client, refreshToken, requestedScopes, resource) {
      const key = sha256Hex(refreshToken);
      return transaction(next => {
        const entry = next.refreshTokens[key];
        if (!entry || entry.clientId !== client.client_id || entry.expiresAtMs <= Date.now()) {
          throw new InvalidGrantError('Invalid or expired refresh token.');
        }
        const granted = requestedScopes?.length
          ? requestedScopes.filter(s => entry.scopes.includes(s))
          : entry.scopes;
        delete next.refreshTokens[key];
        return issueTokens(next, {
          clientId: client.client_id,
          grantedScopes: granted.length ? granted : entry.scopes,
          resource: resource?.href || entry.resource,
        });
      });
    },

    async verifyAccessToken(token) {
      const entry = store.tokens[sha256Hex(token)];
      if (!entry || entry.expiresAtMs <= Date.now()) {
        throw new InvalidTokenError('Invalid or expired access token.');
      }
      return {
        token,
        clientId: entry.clientId,
        scopes: entry.scopes,
        expiresAt: Math.floor(entry.expiresAtMs / 1000),
        resource: new URL(entry.resource),
      };
    },

    async revokeToken(client, request) {
      const key = sha256Hex(request.token);
      await transaction(next => {
        if (next.tokens[key]?.clientId === client.client_id) delete next.tokens[key];
        if (next.refreshTokens[key]?.clientId === client.client_id) delete next.refreshTokens[key];
      });
    },

    hasWriteProblem: () => writeProblem,
    // 拿到某个 access token 对应的客户端资料，用来判断这个平台的连接器收不收 image content。
    // 只回 clientId 与 redirect_uris，不回任何凭据。
    async clientForAccessToken(token) {
      const entry = store.tokens[sha256Hex(String(token || ''))];
      if (!entry) return null;
      const client = store.clients[entry.clientId];
      return {
        clientId: entry.clientId,
        redirectUris: Array.isArray(client?.redirect_uris) ? [...client.redirect_uris] : [],
        clientName: client?.client_name || '',
      };
    },
    close: () => saveChain,
  };
}
