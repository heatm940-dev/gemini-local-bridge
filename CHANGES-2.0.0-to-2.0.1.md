# 变更说明：1.0.2 → 2.0.1

> 基线：上游 `ForeverCG/gemini-local-bridge` v1.0.2（fork 提交 `275e754`）
> 目标：按工作台里 Pro 版承诺的六项能力补齐免费版缺口，并修掉期间发现的显示 bug。
> 结论：六项能力全部可用，其中四项的工程实现强于 Pro 描述。

---

## 一、为什么改

免费版的工作台页面被写死了三处开关，导致「Pro 版介绍里有的能力」在免费版里实际上不存在：

| 位置 | 原代码 | 后果 |
|---|---|---|
| `src/server.mjs` | `enableMemory = false` | 跨 AI 共享记忆整块不可用 |
| `src/server.mjs` | `enableSnapshots = false` | 文件编辑历史面板恒为 `display:none` |
| `src/tools/workspace.mjs` | 无 `view_image` 注册 | 工具列表里根本没有这个工具 |
| `src/tools/projects.mjs` | 只放行 2 个工具，且未传 `readImage` | 交付前审查分支直接不可用 |

所以不是「免费版功能少一点」，而是**面板上写着但点了没反应**。这一版是把它接通，并把工程质量做得比 Pro 描述更硬。

---

## 二、新增模块

| 文件 | 职责 |
|---|---|
| `src/version.mjs` | 版本号唯一来源，读 `package.json`，导出 `PRODUCT_NAME` / `PRODUCT_VERSION` |
| `src/snapshots.mjs` | 文件编辑历史，SQLite 存**原始字节**（非文本 diff） |
| `src/memory.mjs` | 跨 AI 共享记忆 + 项目断点，落 `memory.sqlite` |
| `src/preview.mjs` | 图片预览短链（回环 Host 校验 + TTL + 命中上限） |
| `src/redact.mjs` | 命令回显中的凭据打码 |
| `src/tools/projects.mjs` | 放开 `task_checkpoint` / `delivery_review`，接上 `readImage` |

原先 `server.mjs:271`、`server.mjs:282`、`tools/workspace.mjs:24` 三处硬编码 `1.0.2`，现在统一走 `version.mjs`。

---

## 三、六项能力逐条对照

### 1. 文件编辑历史恢复（2.0.0 新增）

- `write_file` / `edit_file` 动盘前把原文件按**原始字节**存快照。
- 存字节不存文本 diff —— diff 在 CRLF / 编码混用时恢复会改字节。
- 恢复前校验 SHA-256；快照被外部改过就拒绝恢复。
- **回滚本身先拍一张快照**，误点可以再撤销。
- 新建文件的快照，恢复动作 = 删除该文件，不留空壳。
- 单文件超 32 MB 只记元数据并标记不可恢复；默认每文件 20 版、总量 512 MB，按最老先删。
- 回滚路径重新过 `checkedPath`，权限模式收紧后旧快照不能越权写盘。

### 2. 跨 AI 共享记忆（2.0.0 新增）

- `memory_save` / `memory_list` / `memory_search` / `memory_delete` 管长期事实，`project_checkpoint` 管任务断点。
- ChatGPT 版桥与 Gemini 版桥指向同一 `stateDir` 时断点天然互通。
- 面板支持关键词搜索、逐条删除；删除动作写审计日志。
- 搜索对 `%` / `_` 做 `ESCAPE`，不会退化成全表匹配。

### 3. 图片预览（2.0.0 新增）

- 新增 `view_image`，按 **magic bytes** 判类型（PNG/JPEG/WebP/GIF/BMP），改扩展名无效，单张上限 8 MiB。
- 双通道：能收 image content 的客户端（ChatGPT）直接给图；收不了的（Gemini，回调域 `*.googleusercontent.com`）自动换成 `127.0.0.1` 上的预览短链。
- 短链 24 字节随机 token、5 分钟过期、限回环 Host、有命中次数上限（浏览器刷新不丢图，但也不能当图床）。
- 按 bearer token 反查客户端再决定给不给图，不再无条件剥 `image`。

### 4~6. 文件索引查找 / 批量分页读取 / 中文 UTF-8 命令

原有能力，本版做了三处加固：

- `run_command` 在调用方断开时**立即结束进程树**，不再空转到超时。
- 回显里的 Owner 密码等凭据统一打码（`src/redact.mjs`）。
- 中文实测：Node / Python / PowerShell 三引擎输出均为正确 UTF-8，无乱码。

---

## 四、2.0.1 修掉的 bug：时间显示差 8 小时

### 现象

同一页面上：

- 「文件编辑历史」显示 `2026/12/5 11:48:22`
- 「跨 AI 共享记忆」显示 `2026-12-05 03:48:22`

差整整 8 小时，看起来像时区或数据错乱。

### 根因

`src/console.html:602` 和 `:609`：

```js
esc((c.updatedAt || '').slice(0, 19).replace('T', ' '))
```

记忆 / 断点的时间是 `new Date().toISOString()` 存的 **UTC 串**。`slice(0,19)` 把 UTC 当本地时间直出，在 `+08:00` 上必然慢 8 小时。而快照面板用的是 `new Date(s.at).toLocaleString()`（正确），两栏互相打架。

### 修法

新增 `fmtLocal(iso)`（`src/console.html:370` 附近）：`new Date(iso)` 解析后按浏览器时区补零格式化 `YYYY-MM-DD HH:mm:ss`，断点与记忆两处全部改走它。

### 防回归

`test/verify-console-api.mjs` 新增第 9 条断言：

- 源码里不允许再出现 `updatedAt` 后跟 `slice(0, 19)`；
- 必须存在 `function fmtLocal(`；
- `fmtLocal(c.updatedAt)` 与 `fmtLocal(i.updatedAt)` 两处都在。

断言数从 8 增至 9。

---

## 五、验证

### 单元 / 集成测试

```
PERMISSION_DEFAULTS_PASS
AUTHORIZE_PAGE_PRIVACY_PASS
PRIVATE_STATE_GUARD_PASS
GEMINI-LOCAL-BRIDGE_VERIFY_PASS
CAPABILITIES_VERIFY_PASS (23 checks)
CONSOLE_API_VERIFY_PASS (9 checks)
```

### UI 审计

- `npm run audit` → `totalLeaves: 139, lowCount: 0`（无低于 WCAG 阈值的对比度）
- `npm run shot` → 单进程 CDP 截图成功，页面标题 `Omni Local Bridge 安全控制工作台`

v2.0.0 开发中顺带修过一个用 DOM 检查发现不了的 bug：`.btn-ghost` 类在 CSS 里根本没定义，
「退出服务」按钮浅底配浅字，对比度 1.24:1，肉眼几乎不可见。补上类定义后审计归零。

### 端到端（真实 OAuth 链路，12/12 通过）

走的是与 Gemini 网页端完全相同的路径：`POST /register` → `POST /authorize`（owner_token）→ `POST /token`（PKCE）→ SDK 连 `/mcp`。

| 步骤 | 结果 |
|---|---|
| write_file 写盘 + 自动拍快照 | ✅ |
| read_file 读回 | ✅ 内容一致 |
| edit_file 替换 | ✅ `replacements: 1` |
| Gemini 端 view_image | ✅ 正确降级成预览短链，不返回 image content |
| 伪装 `.png` 的文本文件 | ✅ 按 magic bytes 拒绝，返回 `[NOT_AN_IMAGE]` |
| memory_save / memory_list | ✅ 跨端可读 |
| local_status 能力自报 | ✅ snapshots / sharedMemory / imagePreview 全 true |
| Node 中文输出 | ✅ `中文测试` |
| Python 中文输出 | ✅ `中文输出` |
| 控制台 `/api/rollback` 按字节回滚 | ✅ 退回 v0 |

---

## 六、测试与工具链变更

新增：

- `test/demo-console.mjs` — 造工作区 + 快照 + 记忆的夹具，同进程起控制台，供截图/审计复用
- `test/shot-inline.mjs` — 单进程 CDP 截图（`npm run shot`）
- `test/cdp-audit.mjs` — 全页对比度审计（`npm run audit`，阈值 2.0）
- `test/verify-capabilities.mjs` — 新能力端到端
- `test/verify-console-api.mjs` — 控制台 REST 接口

删除：

- `test/shot-console.mjs` — 会留子进程占住 `memory.sqlite`
- `test/cdp-check.mjs` — 被 `shot-inline.mjs` 取代

> 截图为什么要单进程：原做法是「后台起服务 + 另一个进程截图」，后台任务被回收时服务先退出，
> Chrome 只拍到空白页。改成测试环境 + 服务 + CDP 截图全在同一进程内，退出前统一收尾。

---

## 七、文档与版本

- `package.json` / `package-lock.json` → `2.0.1`
- `CHANGELOG.md` 补 2.0.1 段
- `README.md`：badge 与下载链接从写死 `v1.0.2` 改为 `releases/latest` / `CHANGELOG.md`，
  避免每次发版留一堆过期直链

---

## 八、未包含在本版

- **未出 Windows 运行包**。`client/` 下的 C# 源码与 `.github/` 工作流本版**未改动**
  （与 v1.0.2 逐字节一致），因此没有重跑 `prepare-workbench.py` 打包 exe，按源码发布。
- **未做远端发版**。`releases/latest` 会指向旧版本直到有人真正打出 2.0.1 的运行包。
- **未改 `scripts/installer.ps1` 与 `scripts/start-configured.ps1`**，同样与 v1.0.2 一致。