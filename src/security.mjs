import fs from 'node:fs/promises';
import path from 'node:path';

export const blocked = (text, code) => ({
  isError: true,
  content: [{ type: 'text', text: code ? `[${code}] ${text}` : text }],
  ...(code ? { _meta: { code } } : {}),
});

export function withinRoot(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

export function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

const privateDirectories = Symbol('privateDirectories');

export function protectStateDirectory(settings, stateDir, realStateDir) {
  Object.defineProperty(settings, privateDirectories, {
    value: [path.resolve(stateDir), realStateDir],
  });
  return settings;
}

export function isPrivatePath(target, settings) {
  return (settings[privateDirectories] || []).some(root => withinRoot(root, target));
}

function assertPublicPath(target, settings) {
  if (isPrivatePath(target, settings)) {
    throw Object.assign(new Error('The bridge runtime directory is private.'), { code: 'PRIVATE_BRIDGE_STATE' });
  }
}

export async function checkedPath(input, settings, { creating = false } = {}) {
  if (typeof input !== 'string' || !input.trim()) {
    throw Object.assign(new Error('A non-empty file or directory path is required.'), { code: 'INVALID_PATH' });
  }
  const workspaceReal = await fs.realpath(settings.workspace);
  const allowedRoots = [workspaceReal];
  for (const extra of settings.extraDirectories || []) {
    try {
      allowedRoots.push(await fs.realpath(extra));
    } catch {
      // Ignore non-existent extra directories during path resolution.
    }
  }

  const requested = input.trim();
  if (process.platform === 'win32') {
    const relativeToDrive = requested.replace(/^[a-z]:[\\/]/i, '');
    if (/^[\\/]{2}[?.][\\/]/.test(requested) || relativeToDrive.includes(':')) {
      throw Object.assign(new Error('Use a regular file-system path.'), { code: 'INVALID_PATH' });
    }
  }
  const candidate = path.resolve(workspaceReal, requested);
  assertPublicPath(candidate, settings);
  const inAllowedRoots = target => allowedRoots.some(root => withinRoot(root, target));

  if (settings.permissionMode !== 'full' && !inAllowedRoots(candidate)) {
    throw Object.assign(
      new Error(`Path "${input}" is outside the allowed workspace in ${settings.permissionMode} mode.`),
      { code: 'PATH_OUTSIDE_WORKSPACE' },
    );
  }

  let cursor = candidate;
  let missingSuffix = '';
  while (true) {
    try {
      const real = await fs.realpath(cursor);
      const resolved = path.resolve(real, missingSuffix);
      assertPublicPath(resolved, settings);
      const entry = await fs.lstat(cursor);
      if (!samePath(cursor, real) || entry.isSymbolicLink() || (entry.isFile() && entry.nlink !== 1)) {
        throw Object.assign(new Error('Symbolic links and hard-linked files are disallowed.'), { code: 'LINK_DISALLOWED' });
      }
      if (settings.permissionMode !== 'full' && !inAllowedRoots(resolved)) {
        throw Object.assign(
          new Error(`Resolved path "${resolved}" escapes the allowed workspace.`),
          { code: 'PATH_ESCAPES_WORKSPACE' },
        );
      }
      return resolved;
    } catch (err) {
      if (err.code !== 'ENOENT' || !creating) throw err;
      const entry = await fs.lstat(cursor).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
      if (entry?.isSymbolicLink()) {
        throw Object.assign(new Error('Symbolic links are disallowed.'), { code: 'LINK_DISALLOWED' });
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) throw err;
      missingSuffix = path.join(path.basename(cursor), missingSuffix);
      cursor = parent;
    }
  }
}

const approvalErrorMap = {
  declined: ['APPROVAL_DECLINED', 'The local user declined this request.'],
  timeout: ['APPROVAL_TIMEOUT', 'No response to the local approval dialog within 25 seconds.'],
  unavailable: ['APPROVAL_UNAVAILABLE', 'Local approval dialog is unavailable in this session.'],
  cancelled: ['APPROVAL_CANCELLED', 'Caller disconnected before local approval.'],
  too_long: ['APPROVAL_DETAILS_TOO_LONG', 'Request payload is too long for local approval dialog.'],
};

export async function gateAction({ tool, args, kind, settings, signal, customApprove }) {
  if (settings.emergencyPaused) {
    return { allow: false, code: 'EMERGENCY_PAUSED', message: 'Bridge is paused by the local user via the control console.' };
  }
  if (tool.startsWith('win_') && settings.permissionMode !== 'full') {
    return { allow: false, code: 'DESKTOP_FULL_REQUIRED', message: 'Desktop tools require explicit full host access.' };
  }
  if (kind === 'read') {
    return { allow: true };
  }
  if (settings.permissionMode === 'readonly') {
    return { allow: false, code: 'READONLY_MODE', message: `Tool "${tool}" is blocked while permission mode is readonly.` };
  }
  if (settings.approvalMode === 'auto') {
    return { allow: true };
  }
  if (customApprove) {
    const outcome = await customApprove(tool, args, signal);
    if (outcome === 'approved') return { allow: true };
    const [code, message] = approvalErrorMap[outcome] ?? approvalErrorMap.unavailable;
    return { allow: false, code, message };
  }
  if (kind === 'write') {
    return { allow: true };
  }
  return {
    allow: false,
    code: 'COMMAND_BLOCKED',
    message: 'Command execution is disabled in the local console settings. Enable command execution in the console to run commands.',
  };
}
