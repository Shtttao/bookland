<p align="center"><img src="reader/icon.png" width="88" alt="书屿图标"></p>
<h1 align="center">bookland · 书屿</h1>
<p align="center"><b>你的ai书友</b></p>
<p align="center">在 Mac 上把 PDF 读成一本书。想聊几句时，让你自己的 Agent 坐到旁边。</p>
<p align="center"><a href="docs/AGENTS.md">让 Agent 帮我装</a> · <a href="#自己构建">自己构建</a> · <a href="https://github.com/Shtttao/bookland/releases">Mac 下载</a> · <a href="reader/adapters/README.md">接入新工具</a> · <a href="LICENSE">Apache-2.0</a></p>

![《潮汐邮局》第二章，展开问书并回看第 2、3 页的线索](docs/img/ask.png)

> 那封信为什么十年都没寄出去？信封上的小路在前文出现过吗？

读长篇小说时，前几章的一句话，可能到这里才有了分量。按 **⌘J** 打开「问书」，选「读到这里」，让书友帮你找出前文的线索。点回答下的页码去核对，再点「回到原处」接着读。收起侧栏，纸面就还给了故事。

上图使用仓库自带的原创短篇 [《潮汐邮局》](reader/assets/tide.pdf)。截图取自实际阅读前端，书架使用演示数据，问答为标注过的示例。你可以用同一本书试自己的模型。

## 把这段话发给你的 Agent

适用于能在你的 Mac 上读写文件和执行终端命令的编程助手。把方括号中的内容换成你自己的选择。

```text
帮我在这台 Mac 上部署 https://github.com/Shtttao/bookland 。
先检查已有目录，保护原书架和修改。阅读 AGENTS.md、docs/AGENTS.md 和 reader/adapters/README.md。
检查环境，在独立目录构建 Bookland，运行离线检查，然后打开应用。
我想用【Codex CLI / Claude Code / Kimi CLI / Antigravity / DeepSeek CLI / DeepSeek API / 我的其他 CLI / 只离线看书】。
只接我选的工具。需要适配器时，请按仓库协议为本机生成或实现，先用模拟数据验证。
不要读取我的密钥、复制私人书籍、默认发送全文或自行切换服务商。需要登录或授权时由我在本机确认。
交付应用路径、连接步骤、通过与未通过的测试，以及断开方法。标明是否真的调用过模型。
```

负责安装的助手和阅读时回答问题的模型可以不同。安装完成后，在书架左下角打开 **AI 插件**，选择连接方式。即使没有模型账号，也可以导入和阅读 PDF。

## 从导入到续读

| 浏览书架 | 安静阅读 |
| --- | --- |
| ![书架演示，含继续阅读、搜索、收藏和书签](docs/img/shelf.png) | ![收起问书后，按章节和屏幕尺寸排版的正文](docs/img/reader.png) |

- **PDF 不用来回放大。** 文字版提取正文，扫描页交给 Mac 本机 OCR。后台按页处理并保存断点，内存紧张时会等待。遇到复杂图表、脚注或疑似识别错误，可切回原版。
- **按章节读。** 调整字号、行距和窗口大小时重新分页，尽量在分句结束处翻页。目录、书签和自动保存的阅读位置帮你接上上次的进度。
- **带着上下文讨论。** 从选句追问人物动机，或请书友按出场顺序整理人物关系。可以限制到当前进度，有目录时可选当前章节，读完还可选全书讨论。对话随书保存在本机。
- **书架自己带走。** 可将书架、PDF、进度和书签导出为 ZIP，再在另一台 Mac 上导入。ZIP 未加密，不含问书历史和插件设置。请妥善保管。

## 接入自己的 AI

| 在「AI 插件」里选择 | 仓库提供什么 | 你或助手需要准备什么 |
| --- | --- | --- |
| Codex CLI | 原生调用与输出校验 | 已安装、登录且兼容的可执行文件 |
| Claude Code、Kimi CLI | [适配器生成器](reader/adapters/adapter.cjs) | 用本机程序生成适配器，在应用中选生成的文件 |
| Antigravity、DeepSeek CLI、自定义 CLI | 统一的 JSON v1 接口、[离线示例](reader/adapters/example.cjs)和验收工具 | 按本机客户端版本实现或选用可信适配器，需要支持非交互调用 |
| DeepSeek API | 原生连接与模型检查 | 在系统窗口自行输入密钥和可用模型 ID |

完整步骤见 [Agent 部署与连接指南](docs/AGENTS.md)。想给其他 CLI 加支持，从 [请求、响应与验收示例](reader/adapters/README.md) 开始。普通聊天窗口不会自动连进阅读器。各家真实服务的可用性取决于本机版本、登录状态和权限。

**数据由你决定。** 阅读、识别和本机复核默认无需联网。连接只在本次运行期间有效，接入 CLI 后也可能调用云端服务并产生费用。问书会将问题、相关摘录和近期对话交给所选工具。开启整书 AI 整理会分批发送全文，默认关闭。仅运行你信任的适配器。

「读到这里」限制的是检索范围。原版模式按页末计算，模型也可能知道后续情节。回答可能有误，页码方便你核实出处。

## 自己构建

需要 macOS 14 或更新版本、Git、带 macOS SDK 的 Xcode 或 Command Line Tools、Node.js 22.13+ 和 npm。首次安装依赖时需要联网。

```sh
git clone https://github.com/Shtttao/bookland.git
cd bookland
bash scripts/setup-mac.sh
bash scripts/check.sh
open output/Bookland.app
```

默认生成适配当前 Mac 的应用。要同时包含 Apple Silicon 与 Intel，请使用支持两种架构的 SDK，执行 `bash scripts/setup-mac.sh --universal`。应用使用本地临时签名，未经过 Apple 公证。若系统拦截下载的应用，建议直接从源码构建，保留系统安全设置。构建不会自动安装、覆盖已有阅读器或导入私人书库。

第一次打开，点「试读书单」中的《潮汐邮局》，读到第 3 页。想先体验连接过程，可以在「自定义 CLI」中选 [example.cjs](reader/adapters/example.cjs)，它只给出离线演示回答。要验证扫描识别，可导入 [单页扫描练习](reader/tests/scan.pdf)。

## 参与开发

- [前端](reader/web) 负责书架、章节、分页、阅读锚点、问书与引用回跳。
- [Mac 原生端](reader/apple/Mac) 负责文件存取、PDFKit、Vision OCR、内存保护和 Agent 进程。[ReaderHost](reader/apple/Shared/ReaderHost.swift) 连接 WKWebView 与原生功能。
- [给编程 Agent 的操作说明](AGENTS.md) 列出各模块入口、部署顺序与验收要求。修改源文件后重新构建，勿直接修改生成的 HTML。
- `bash scripts/check.sh` 检查签名、阅读核心、适配器和内存保护策略。未安装 Google Chrome 时会提示跳过两组浏览器测试。
- `bash scripts/check.sh --full` 还会用隔离书库测试原生文件调度和真实 Vision OCR。若出现内存保护提示，等系统压力稳定再重试，勿调高阈值。
- 在已登录的 Mac 图形会话运行 `bash reader/apple/smoke.sh`，验证 WKWebView 中的导入、翻页、问书演示、备份与重启续读。

首版只发布 **macOS**。Windows、iOS、Android 和鸿蒙在后续计划中。欢迎在 [Issues](https://github.com/Shtttao/bookland/issues) 分享排版问题或新适配器的兼容情况。请使用可公开的最小样例，移除密钥、原书和个人对话。

如果它让你愿意多读一章，欢迎给 bookland 一颗 Star。

[Apache License 2.0](LICENSE) · [第三方组件](NOTICE)
