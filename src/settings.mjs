import fs from 'node:fs/promises';
import path from 'node:path';
import { samePath, withinRoot } from './security.mjs';

export const PERMISSION_MODES = ['readonly', 'workspace', 'full'];
export const APPROVAL_MODES = ['auto', 'prompt'];

export function defaultSettings(projectRoot) {
  return {
    permissionMode: 'readonly',
    approvalMode: 'prompt',
    emergencyPaused: false,
    workspace: path.join(projectRoot, 'workspaces'),
    extraDirectories: [],
    publicOrigin: '',
    pathPrefix: '',
    bridgePort: Number(process.env.BRIDGE_PORT) || 3135,
    consolePort: Number(process.env.CONSOLE_PORT) || 3136,
    accessTokenDays: 7,
    refreshTokenDays: 7,
    commandTimeoutSec: 65,
    screenshotCompress: true,
    screenshotMaxKb: 90,
    // 编辑历史与共享记忆：默认开启。关掉之后写文件不再落备份、记忆工具整体消失。
    snapshotEnabled: true,
    snapshotKeepPerFile: 20,
    snapshotMaxTotalMb: 512,
    memoryEnabled: true,
    memoryMaxItems: 2000,
  };
}

export function normalizeSettings(raw, defaults) {
  const s = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!raw || !PERMISSION_MODES.includes(raw.permissionMode)) {
    s.permissionMode = 'readonly';
    s.approvalMode = 'prompt';
  } else if (!APPROVAL_MODES.includes(raw.approvalMode)) {
    s.approvalMode = 'prompt';
  }
  s.emergencyPaused = Boolean(s.emergencyPaused);
  s.workspace = typeof s.workspace === 'string' && s.workspace.trim()
    ? path.resolve(s.workspace.trim())
    : defaults.workspace;
  s.extraDirectories = Array.isArray(s.extraDirectories)
    ? [...new Set(s.extraDirectories.map(d => (typeof d === 'string' ? d.trim() : '')).filter(Boolean).map(d => path.resolve(d)))]
    : [];
  s.publicOrigin = typeof s.publicOrigin === 'string' ? s.publicOrigin.trim().replace(/\/+$/, '') : '';
  s.pathPrefix = typeof s.pathPrefix === 'string'
    ? (s.pathPrefix.trim() ? '/' + s.pathPrefix.trim().replace(/^\/+|\/+$/g, '') : '')
    : '';
  s.bridgePort = Math.max(1024, Math.min(65535, Math.round(Number(s.bridgePort) || defaults.bridgePort)));
  s.consolePort = Math.max(1024, Math.min(65535, Math.round(Number(s.consolePort) || defaults.consolePort)));
  s.accessTokenDays = Math.max(1, Math.min(30, Math.round(Number(s.accessTokenDays) || 7)));
  s.refreshTokenDays = Math.max(1, Math.min(90, Math.round(Number(s.refreshTokenDays) || 7)));
  s.commandTimeoutSec = Math.max(5, Math.min(600, Math.round(Number(s.commandTimeoutSec) || 65)));
  s.screenshotCompress = s.screenshotCompress !== false;
  s.screenshotMaxKb = Math.max(20, Math.min(512, Math.round(Number(s.screenshotMaxKb) || 90)));
  s.snapshotEnabled = s.snapshotEnabled !== false;
  s.snapshotKeepPerFile = Math.max(1, Math.min(200, Math.round(Number(s.snapshotKeepPerFile) || 20)));
  s.snapshotMaxTotalMb = Math.max(16, Math.min(8192, Math.round(Number(s.snapshotMaxTotalMb) || 512)));
  s.memoryEnabled = s.memoryEnabled !== false;
  s.memoryMaxItems = Math.max(50, Math.min(20000, Math.round(Number(s.memoryMaxItems) || 2000)));
  return s;
}

const missingWorkspaceCodes = new Set(['ENOENT', 'ENOTDIR']);

async function readWorkspace(folder) {
  const directory = await fs.opendir(folder);
  await directory.close();
}

export async function getWorkspaceProblem(settings, projectRoot) {
  const previousRoot = settings.workspaceInstallRoot;
  if (typeof previousRoot === 'string' && path.isAbsolute(previousRoot) &&
      withinRoot(path.join(previousRoot, 'workspaces'), settings.workspace) &&
      !samePath(previousRoot, projectRoot)) {
    return { code: 'WORKSPACE_MOVED', message: '安装目录已变更。请核对文件所在位置，重新选择主工作区并保存。' };
  }
  try {
    await readWorkspace(settings.workspace);
    return null;
  } catch (error) {
    return missingWorkspaceCodes.has(error.code)
      ? { code: 'WORKSPACE_MISSING', message: '主工作区目录找不到。请接回原磁盘，或重新选择已有的项目文件夹并保存。' }
      : { code: 'WORKSPACE_UNAVAILABLE', message: '主工作区无法读取。请检查磁盘及目录访问权限，或重新选择工作区并保存。' };
  }
}

export async function loadSettings(stateDir, projectRoot) {
  const defaults = defaultSettings(projectRoot);
  const file = path.join(stateDir, 'settings.json');
  try {
    const raw = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid bridge settings.');
    return normalizeSettings(raw, defaults);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(defaults.workspace, { recursive: true });
    defaults.workspaceInstallRoot = path.resolve(projectRoot);
    await fs.writeFile(file, JSON.stringify(defaults, null, 2) + '\n', 'utf8');
    return defaults;
  }
}

export async function saveSettings(stateDir, patch, current, projectRoot) {
  const defaults = defaultSettings(projectRoot);
  const next = normalizeSettings({ ...current, ...patch }, defaults);
  await fs.mkdir(stateDir, { recursive: true });
  if (next.publicOrigin) {
    const origin = new URL(next.publicOrigin);
    if (origin.protocol !== 'https:' || origin.origin !== next.publicOrigin) throw new Error('Enter an HTTPS origin without a path.');
  }
  if (next.pathPrefix && !/^([/][A-Za-z0-9_-]+)+$/.test(next.pathPrefix)) throw new Error('Invalid URL path prefix.');
  if (next.bridgePort === next.consolePort) throw new Error('Bridge and console ports must differ.');
  if (Object.hasOwn(patch, 'workspace') || Object.hasOwn(patch, 'extraDirectories')) {
    const install = await fs.realpath(projectRoot);
    const privateDir = await fs.realpath(stateDir);
    const defaultWorkspace = path.join(install, 'workspaces');
    if (Object.hasOwn(patch, 'workspace') &&
        (typeof patch.workspace !== 'string' || !path.isAbsolute(patch.workspace.trim()))) {
      throw Object.assign(new Error('请选择已有的主工作区文件夹，或填写其完整路径。'), { status: 400 });
    }
    const folders = [
      ...(Object.hasOwn(patch, 'workspace') ? [next.workspace] : []),
      ...(Object.hasOwn(patch, 'extraDirectories') ? next.extraDirectories : []),
    ];
    for (const folder of folders) {
      let real;
      try {
        await readWorkspace(folder);
        real = await fs.realpath(folder);
      } catch {
        throw Object.assign(new Error('文件夹不存在或无法读取，请重新选择：' + folder), { status: 400 });
      }
      if (withinRoot(real, install) || withinRoot(real, privateDir) || withinRoot(privateDir, real) ||
          (withinRoot(install, real) && !withinRoot(defaultWorkspace, real))) {
        throw Object.assign(new Error('请选择独立项目文件夹，或使用安装目录中的 workspaces 文件夹。'), { status: 400 });
      }
    }
  }
  if (Object.hasOwn(patch, 'workspace')) {
    if (withinRoot(defaults.workspace, next.workspace)) next.workspaceInstallRoot = path.resolve(projectRoot);
    else delete next.workspaceInstallRoot;
  }
  const file = path.join(stateDir, 'settings.json');
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
  await recordSettingsBackup(stateDir, next).catch(() => {});
  return next;
}

export async function recordSettingsBackup(stateDir, settings) {
  const file = path.join(stateDir, 'settings.last-good.json');
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    await fs.writeFile(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, file);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}
