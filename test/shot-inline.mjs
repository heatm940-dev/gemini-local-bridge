// 截图：同进程起控制台 → CDP Page.captureScreenshot → 收干净。
// 输出 JPEG，可指定尺寸与是否全页。
// 用法：node test/shot-inline.mjs [out.jpg] [width] [height] [fullPage]
import fs from 'node:fs/promises';
import path from 'node:path';
import { startDemoConsole, openChrome } from './demo-console.mjs';

const outPath = path.resolve(process.argv[2] || 'console.jpg');
const width = Number(process.argv[3] || 1280);
const height = Number(process.argv[4] || 900);
const fullPage = process.argv[5] === '1';

const demo = await startDemoConsole();
const chrome = await openChrome({ width, height });

try {
  await chrome.goto(demo.url);

  // 截前确认真的渲染了，避免拍到 ERR_CONNECTION_REFUSED 还当成功
  const title = await chrome.evaluate('document.title');
  if (!title || /无法访问|cannot be reached|拒绝/i.test(title)) {
    throw new Error('页面未正常渲染，title=' + title);
  }

  let clip;
  if (fullPage) {
    const { cssContentSize } = await chrome.send('Page.getLayoutMetrics');
    clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
  }

  const shot = await chrome.send('Page.captureScreenshot', {
    format: 'jpeg', quality: 62, captureBeyondViewport: fullPage,
    ...(clip ? { clip } : {}),
  });

  const buf = Buffer.from(shot.data, 'base64');
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, buf);

  console.log(JSON.stringify({
    out: outPath, kb: Math.round(buf.length / 1024),
    pageTitle: title, viewport: `${width}x${height}`, fullPage,
  }));
} finally {
  await chrome.close();
  await demo.cleanup();
}
process.exit(0);