// 版本号唯一来源：只读一次 package.json，避免三处硬编码漂移。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(here, '..', 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

export const PRODUCT_NAME = 'gemini-local-bridge';
export const PRODUCT_VERSION = manifest.version;