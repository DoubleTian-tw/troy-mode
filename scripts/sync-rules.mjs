#!/usr/bin/env node
// 把 rules/zh-TW.md（唯一來源）同步到 troy-unslop 的獨立副本。
// 單獨安裝 troy-unslop 時不會有 repo 根目錄的 rules/，所以 skill 內需要自帶一份。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(ROOT, 'rules', 'zh-TW.md');
const dest = path.join(ROOT, 'skills', 'troy-unslop', 'assets', 'zh-TW.md');

fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(src, dest);
console.log(`已同步：${path.relative(ROOT, src)} -> ${path.relative(ROOT, dest)}`);
