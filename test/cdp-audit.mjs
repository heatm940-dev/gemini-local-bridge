// 对比度审计：找全页可读性不达标的元素（阈值 2.0，低于这个值肉眼基本看不清）。
// 用法：node test/cdp-audit.mjs
import { startDemoConsole, openChrome } from './demo-console.mjs';

const demo = await startDemoConsole();
const chrome = await openChrome({ width: 1280, height: 900 });

try {
  await chrome.goto(demo.url);

  const report = await chrome.evaluate(`(() => {
    const parse = c => {
      const m = c.match(/rgba?\\(([^)]+)\\)/);
      if (!m) return null;
      const p = m[1].split(',').map(Number);
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    };
    const lum = ({ r, g, b }) => {
      const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const blend = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1,
    });
    const ratio = (a, b) => {
      const l1 = lum(a), l2 = lum(b);
      return +(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05))).toFixed(2);
    };
    // 逐层合成：从 html 往里叠加，半透明背景（如 #ffffff1a）必须压到真实底色上算，
    // 只取"第一个不透明背景"会把 hero 里的透明按钮误判成白底。
    const bgOf = el => {
      const layers = [];
      for (let n = el; n; n = n.parentElement) {
        const c = parse(getComputedStyle(n).backgroundColor);
        if (c && c.a > 0.001) layers.push(c);
        if (c && c.a >= 0.999) break;
      }
      let base = { r: 255, g: 255, b: 255, a: 1 };
      for (const layer of layers.reverse()) base = blend(layer, base);
      return base;
    };

    const rows = [];
    for (const el of document.querySelectorAll('button, a, .cap-tag, td, th, label, span, h1, h2, h3, p, li')) {
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity < 0.1) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      const txt = el.textContent.trim();
      if (!txt || el.children.length > 0) continue; // 只看叶子文本节点，避免父元素重复计数
      const fgRaw = parse(cs.color);
      if (!fgRaw) continue;
      const bg = bgOf(el);
      rows.push({
        tag: el.tagName.toLowerCase(),
        cls: typeof el.className === 'string' ? el.className.slice(0, 32) : '',
        id: el.id || '',
        text: txt.slice(0, 26),
        color: cs.color,
        contrast: ratio(blend(fgRaw, bg), bg),
        disabled: el.disabled === true,
      });
    }
    const low = rows.filter(r => r.contrast < 2.0);
    return { totalLeaves: rows.length, lowCount: low.length, low: low.slice(0, 30) };
  })()`);

  console.log(JSON.stringify(report, null, 2));
} finally {
  await chrome.close();
  await demo.cleanup();
}
process.exit(0);