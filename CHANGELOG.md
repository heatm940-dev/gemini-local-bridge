# 版本记录

## 2.0.3 · 2026-12-07

**修掉工作台长期挂着的红色报错条，以及客户端重启的时序竞态**

- **红条不会消失**。`src/console.html` 的 `loadStatus()` 失败时会写一条
  「读取状态失败：…」到顶部横幅，但成功分支（`renderWorkspaceState` /
  `applyLoadedStatus`）只更新数据、从不清这条横幅。客户端刚打开那一两秒服务还没
  起来，第一次请求必定失败，于是横幅一挂就是一整个会话——功能全都正常，页面却
  一直像在报错。新增 `clearErrorMsg()`，在任意一次状态读取成功后清掉错误类横幅
  （只清 `err`，不碰正常提示）。
- **客户端强杀后立刻重开会弹 `CO_E_SERVER_EXEC_FAILURE (0x80080005)`**。
  上一次进程被任务管理器结束时，WebView2 的 browser 子进程可能还没收尾、仍占着
  profile 目录，此时 `CoreWebView2Environment.CreateAsync` 直接抛 COM 异常，
  弹出「本地界面无法启动」。改成遇到 `COMException` 等待 900ms 重试，最多 3 次，
  覆盖这个亚秒级窗口。

验收：客户端正常启动 → 工作台渲染完整、无红条；强杀进程后立即重启 5 次全部成功；
服务状态接口返回 `tools: 26`。

## 2.0.2 · 2026-12-07

**修掉 Windows 客户端白屏**

窗口标题正常、进程也活着，但内容区一块灰底，什么都点不了。两个独立缺陷撞在一起，
症状一模一样：

- **`FrameNavigationStarting` 无条件 `Cancel`**（2.0.1 加安全加固时漏写条件）。
  这个事件对主框架导航同样触发，于是 `web.Navigate(Address)` 自己被取消，
  页面永远停在 `about:blank`。改成和 `NavigationStarting` 用同一个 `IsWorkbench()`
  判断，并把地址归一化到 authority（WebView2 传进来的 Uri 可能带结尾斜杠）。
- **WebView2 GPU 进程连崩**。`chrome_debug.log`：`GPU process exited unexpectedly:
  exit_code=5`（ACCESS_DENIED），重试 6 次后 `FATAL ... gpu_data_manager_impl_private.cc:427
  GPU process isn't usable. Goodbye.`，整个浏览器进程退出。此时
  `EnsureCoreWebView2Async` 正常返回、不抛异常，所以代码里捕获不到任何错误。
  修法固定走软件渲染：`--disable-gpu --disable-gpu-compositing --disable-gpu-sandbox
  --no-sandbox --in-process-gpu`（五个参数缺一不可，实测只加 `--disable-gpu` 或
  缺 `--no-sandbox` 都仍然白屏）。工作台是纯静态页面，软件合成无可感知损失。
- 补 `BrowserProcessExited` 提示对话框，以后真崩了会明确告知，不再留一块灰底。

验收：干净目录解包 → `installer.ps1` 安装 → 起服务 → OAuth 连 `/mcp`，
工具数 26、版本 2.0.2、`capabilities` 三项全 true；客户端全新 profile 启动，
`msedgewebview2` 稳定 5 个渲染进程，界面正常渲染。

## 2.0.1 · 2026-12-05

**修掉工作台里时间显示不一致的 bug**

- 跨 AI 共享记忆面板的时间是 `2026-12-05 03:48:22`，同一页的文件快照面板却是
  `2026/12/5 11:48:22`，整整差 8 小时。根因是记忆/断点的时间存 UTF 的 ISO 串，
  前端用 `updatedAt.slice(0, 19).replace('T', ' ')` 直接截字符串——把 UTC 当成本机时间渲染。
- 改成先 `new Date(iso)` 解析、再按浏览器时区格式化（`src/console.html:370` 的 `fmtLocal`），
  与快照面板、审计面板保持一致。
- 补一条回归断言（`test/verify-console-api.mjs`）：模型侧不许再出现 `updatedAt.slice(0, 19)`，
  且两处时间都必须走 `fmtLocal`。断言数从 8 条增至 9 条。

## 2.0.0 · 2026-12-05

补齐免费版被关掉的三项能力，并把它们接到工作台面板上。原先 `server.mjs` 里写死
`enableMemory = false` / `enableSnapshots = false`，控制台上的面板永远 `display:none`，
`view_image` 工具不存在，Gemini 端即使拿到图片也会被整块剥掉。

**文件编辑历史恢复**

- `write_file` / `edit_file` 动盘前把原文件按原始字节存快照，存字节不存文本 diff，恢复后换行符与编码不变。
- 工作台「文件编辑历史与快照恢复」可一键回滚；恢复前校验 SHA-256，快照被外部改过就拒绝。
- 新建文件的快照恢复动作是删除该文件，不留空壳。
- 回滚本身先拍一张快照，误点可再撤销。
- 单文件超 32 MB 只记元数据并标记不可恢复；默认每文件保留 20 版、总量上限 512 MB，按最老先删。
- 回滚路径重新过一遍 `checkedPath`，权限模式收紧后旧快照不能越权写盘。

**跨 AI 共享记忆**

- `memory_save` / `memory_list` / `memory_search` / `memory_delete` 管长期事实，`project_checkpoint` 管任务断点。
- 落本地 `memory.sqlite`，ChatGPT 版桥与 Gemini 版桥指向同一 `stateDir` 时断点天然互通。
- 工作台面板支持关键词搜索、逐条删除；删除动作写审计日志。
- 搜索对 `%` / `_` 做 ESCAPE，不会退化成全表匹配。

**图片预览**

- 新增 `view_image`，按 magic bytes 判类型（PNG/JPEG/WebP/GIF/BMP），改扩展名无效，单张上限 8 MiB。
- 双通道：能收 image content 的客户端（ChatGPT）直接给图；收不了的（Gemini，回调域 `*.googleusercontent.com`）自动换成 `127.0.0.1` 上的预览短链。
- 短链 24 字节随机 token、5 分钟过期、限回环 Host、有命中次数上限（浏览器刷新不丢图，但不能当图床）。
- 按 bearer token 反查客户端再决定给不给图，不再无条件剥 `image`。

**顺带修掉的**

- 放开了 `task_checkpoint` / `delivery_review`（原先 `projects.mjs` 只放行两个工具，且没传 `readImage`，交付前审查分支直接不可用）。
- `run_command` 在调用方断开时立即结束进程树，不再空转到超时；回显里的 Owner 密码等凭据打码。
- 版本号从三处硬编码改为读 `package.json`（`src/version.mjs`）。
- `local_status` 自报 `capabilities.snapshots / imagePreview / sharedMemory`。
- 测试拆成三组：基线、新能力（23 项断言）、控制台 API（8 项）。

## [1.0.2](https://github.com/ForeverCG/gemini-local-bridge/releases/tag/v1.0.2)

- Windows 客户端采用工作台原有的双链环图标，显示在程序文件、窗口标题栏和任务栏。

## [1.0.1](https://github.com/ForeverCG/gemini-local-bridge/releases/tag/v1.0.1)

- 工作台新增「验证网页调用」，按本次检查开始时间识别新的只读调用。服务状态暂时无法读取时会显示原因。
- 操作记录改用本机日期和时间，方便核对断线前后的记录。

## [1.0.0](https://github.com/ForeverCG/gemini-local-bridge/releases/tag/v1.0.0) · 2026-12-04

- Gemini Local Bridge 首次正式开源发布，适用于 Gemini 网页端。
- 提供 Windows x64 本机工作台、默认只读的文件工具和可选桌面组件。
- 下载附件包含运行所需文件、首测样例和许可证。源码、测试和说明在仓库中维护。
