// 图片预览：两条通道一起给。
//  · image content —— 给支持 MCP image 的客户端（ChatGPT 连接器）直接看图。
//  · 本机预览链接 —— Gemini 的连接器不收 image content，只能给它一条
//    127.0.0.1 上的短链，由用户自己点开浏览器看。链接带随机 token、5 分钟过期、
//    只挂在控制台端口（该端口强制只接受回环 Host），不会经公网隧道暴露。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const TTL_MS = 5 * 60_000;
const MAX_PENDING = 30;
// 单条链接允许被读几次：浏览器刷新一次不该把图弄丢，但也不允许被无限次当图床用。
const MAX_HITS_PER_TOKEN = 12;

// 按 magic bytes 判真实类型，不信扩展名（.jpg 里放 png 是常见情况）
export function sniffImageType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  return null;
}

export function createPreviewService({ resolvePath }) {
  const pending = new Map();

  function sweep() {
    const cutoff = Date.now();
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= cutoff) pending.delete(token);
    }
    while (pending.size > MAX_PENDING) {
      pending.delete(pending.keys().next().value);
    }
  }

  async function read(inputPath) {
    const file = await resolvePath(inputPath);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw Object.assign(new Error('预览目标必须是文件。'), { code: 'NOT_A_FILE' });
    if (stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1048576)}MB 上限。`), { code: 'IMAGE_TOO_LARGE' });
    }
    const bytes = await fs.readFile(file);
    const mimeType = sniffImageType(bytes);
    if (!mimeType) {
      throw Object.assign(new Error('只支持 PNG / JPEG / WebP / GIF / BMP，且按文件头校验，改扩展名无效。'), { code: 'NOT_AN_IMAGE' });
    }
    return { file, bytes, mimeType, size: stat.size };
  }

  // 生成到控制台端口的短链；调用方负责把端口拼进去
  function issueToken({ file, bytes, mimeType }) {
    sweep();
    const token = randomBytes(24).toString('base64url');
    pending.set(token, { file, bytes, mimeType, expiresAt: Date.now() + TTL_MS, hits: 0 });
    return { token, expiresAt: new Date(Date.now() + TTL_MS).toISOString() };
  }

  // 浏览器预览允许在 TTL 内重复取（刷新/缩放不会把图弄丢），但计次防止被当成图床。
  function take(token) {
    const entry = pending.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) { pending.delete(token); return null; }
    entry.hits += 1;
    if (entry.hits > MAX_HITS_PER_TOKEN) { pending.delete(token); return null; }
    return entry;
  }

  return { read, issueToken, take, size: () => pending.size };
}

// 把内存里的一块图片字节挂成短链（截图工具用，不走磁盘）。
export function issueBufferToken(preview, { bytes, mimeType, name }) {
  return preview.issueToken({ file: name || 'screenshot', bytes, mimeType });
}