import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { checkedPath } from '../security.mjs';
import { openProjectTasks } from '../projects/project-tasks.mjs';
import { registerProjectTaskTools } from '../projects/project-task-tools.mjs';
import { createFileIndex } from '../projects/file-index.mjs';
import { registerFileIndexTools } from '../projects/file-index-tools.mjs';
import { sniffImageType } from '../preview.mjs';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

// readImage 是 task_checkpoint / delivery_review 的可选依赖：给它们返回 MCP image content。
// 这里只管「读出来是什么」，「客户端能不能收」交给 server.mjs 的平台判定处理。
async function createReadImage(getSettings) {
  return async function readImage({ path: input, maxWidth } = {}) {
    const file = await checkedPath(input, getSettings());
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error('Image path must be a regular file.');
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image must be at most ${Math.round(MAX_IMAGE_BYTES / 1048576)} MiB.`);
    }
    const bytes = await fs.readFile(file);
    const mimeType = sniffImageType(bytes);
    if (!mimeType) throw new Error('Expected PNG, JPEG, WebP, GIF or BMP content (checked by magic bytes).');
    return {
      content: [{ type: 'image', mimeType, data: bytes.toString('base64') }],
      // 没有内置解码器可以真正缩放，如实标注，避免下游误以为拿到的是缩略图
      _meta: { file, mimeType, bytes: stat.size, maxWidthRequested: maxWidth ?? null, scaled: false },
    };
  };
}

export async function openProjectTools({ stateDir, getSettings }) {
  const resolvePath = input => checkedPath(input, getSettings());
  const store = await openProjectTasks({ privateDir: stateDir, checkedPath: resolvePath });
  const index = await createFileIndex({ privateDir: stateDir, projects: store, checkedPath: resolvePath });
  const readImage = await createReadImage(getSettings);
  const tools = [];
  function register(name, description, shape, readOnly, action) {
    const schema = z.object(shape).strict();
    const inputSchema = z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
    delete inputSchema.$schema;
    tools.push({ name, description, schema, inputSchema, kind: readOnly ? 'read' : 'write',
      async run(args) {
        const body = await action(args);
        if (body.content) {
          // 带 image content 的返回（delivery_review 的预览图）会把 review 等字段挂在顶层，
          // 平台侧过滤 image 后会只剩空 content，所以这里把其余字段并成一个 text 项保住信息。
          const extra = { ...body };
          delete extra.content;
          if (Object.keys(extra).length) body.content.push({ type: 'text', text: JSON.stringify(extra) });
          return body;
        }
        return { content: [{ type: 'text', text: JSON.stringify(body) }] };
      }
    });
  }

  registerFileIndexTools(register, index);
  // 原先这里只放行 project_register / project_context，且第三参传 {} 导致 readImage 为 undefined，
  // 于是 task_checkpoint 的交付前审查分支与整个 delivery_review 都不可用。现在全量放行。
  registerProjectTaskTools((name, ...args) => register(name, ...args), store, { readImage });
  register('project_create', 'Create a project directory inside the authorized workspace and register it.',
    { title: z.string().trim().min(1).max(100) }, false, async ({ title }) => {
      if (/[<>:"/\\|?*\x00-\x1f]/.test(title) || /[. ]$/.test(title) || title === '..') throw new Error('Choose a simple directory name.');
      const directory = await checkedPath(title, getSettings(), { creating: true });
      if (title === '.' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])([.]|$)/i.test(title)) throw new Error('Reserved directory name.');
      await fs.mkdir(directory, { recursive: true });
      return store.register({ path: directory, title });
    });

  return { tools, store };
}