# 为 Bookland 接入一个 CLI

本文给写适配器的人和编程 Agent。只想安装或选择工具，请看[接入指南](../../docs/AGENTS.md)。以下命令从仓库根目录运行。

Bookland 启动一个本机可执行文件，向标准输入写入一份请求，读取标准输出中的一份答复。接入新 CLI 通常只需新增一个适配器，无须改书架、阅读界面或 OCR 服务。

| 文件 | 用途 |
| --- | --- |
| [example.cjs](example.cjs) | 可执行的离线示例，演示读取、验证和输出，不运行模型 |
| [verify.cjs](verify.cjs) | 合成材料、三种请求和返回值检查 |
| [adapter.cjs](adapter.cjs) | 为 Claude Code 或 Kimi Code 生成独立的本机适配器 |
| [AIPlugin.swift](../apple/Mac/AIPlugin.swift) | Mac 宿主定义请求上限、JSON Schema、进程管理和结果校验 |

## 先验证一次完整往返

```sh
node reader/adapters/verify.cjs ./reader/adapters/example.cjs
node --test reader/adapters/*.test.cjs
```

第一条命令通过时会显示 `PASS · 合成样本 · status / ask / layout`。在书架点「AI 插件 → 自定义 CLI → 连接」，选择 `reader/adapters/example.cjs`，就能用阅读练习资料检查问书、引用和回跳。演示答复由示例脚本生成，未检验模型能力。

只运行自己检查过的程序。验收器为每次操作创建临时工作目录、HOME 和 TMPDIR，并使用与 Mac 应用一致的 PATH。它不会阻止联网或限制操作系统文件权限。请用带离线替身的版本做协议验收，切勿向未知程序提供真实登录环境。已有的云端适配器可能因为临时 HOME 找不到账号，也可能自行连接外部服务。

## 接受的请求和答复

宿主不附加命令行参数。每个进程只处理一次 `op`，以 UTF-8 从 stdin 读取到 EOF，不依赖换行。输出到 stdout 的内容只能是一个 JSON 对象。成功后以 0 退出，失败时以非零状态退出。不得输出 Markdown 围栏、调试横幅、模型思考过程或多条流式事件。若下游是流式 CLI，在适配器内取出最后一个成功的完整答复。末尾报错时拒绝整轮结果。

### status · 就绪检查

```json
{"version":1,"op":"status","prompt":"","schema":{}}
```

```json
{"installed":true,"loggedIn":true,"version":"本机阅读助手 1.0"}
```

版本说明最长 128 个 UTF-8 字节。按实际情况报告安装和登录状态。纯本机程序无需账号时，`loggedIn` 可表示已准备好接受请求。检查不携带书籍正文。返回未就绪时提供简短的非敏感说明，不要主动登录或弹出交互提示。

### ask · 问书

`ask` 与 `layout` 的请求也含 `version`、`op`、`prompt` 和 `schema`。其中 `prompt` 为包含任务要求及输入资料的字符串，`schema` 为描述答复结构的 JSON 对象。可用以下命令查看与验收器一致的完整请求。

```sh
node -p "JSON.stringify(require('./reader/adapters/verify.cjs').requests.ask, null, 2)"
node -p "JSON.stringify(require('./reader/adapters/verify.cjs').requests.layout, null, 2)"
```

问书资料含 `question`、`selection`、`scope`、`history` 和 `sources`。只依据 `sources` 中提供的原文作答，区分书中事实和推断。依据不足时说明缺什么。合成样本只提供原书第 7 页，允许的答复示例如下。

```json
{"answer":"石桥正在修缮，因此暂时封闭。","pages":[7]}
```

`answer` 是非空纯文本，最多 16,000 个字符。`pages` 只列实际引用的 `sources.page`，须为去重的正整数。没有引用时返回空数组。不要使用重排后的阅读屏序号，或把检索范围外的页码插进来。

### layout · 排版建议

排版资料的 `blocks` 包含 `id`、`page`、`text` 和 `heading`。返回原始块 ID，不输出改写的文字。示例把 20 识别为标题，把 22 合并到前一段。

```json
{"headings":[20],"joins":[22],"hide":[]}
```

- 三个字段都必填，数组之间互斥且各自去重。只能使用输入里出现的非负整数 ID。
- `joins` 只用于紧邻上一块的同页正文续行。不要跨章节或页边界强行拼接。
- `hide` 仅供确认重复的页眉、页脚和独立页码使用。不得隐藏正文、重复对白、图注或脚注。没有把握时保留原文，三个数组都可以为空。

## 从示例接到自己的工具

1. 确认具体 CLI 版本支持无交互输入、禁用工具和扩展、限制读取外部文件。特别是 Antigravity 和 DeepSeek CLI，仓库只提供通用协议入口。检查本机实际二进制和参数，未能验证限制生效时拒绝发送内容。Codex CLI 和 DeepSeek API 已有专用实现。
2. 在仓库外创建自己的可执行文件。可复制 `example.cjs`，保留输入边界检查，替换示例的固定答复。版本检查、工具限制和路径由你的代码控制。调用子进程时指定绝对路径和固定参数，关闭 shell。把任务和 schema 写入标准输入。禁止把书中文字、密钥或正文数据拼成命令。
3. 让适配器将运行结果转换为上面的 JSON。保留宿主传入的任务要求和阅读范围。不要自行检索硬盘、连接其他服务或补读未授权的内容。拒绝工具事件、越界引用和未知操作。不要在 stderr 中记录摘录、账号和密钥。
4. 收到取消或超时时要能结束子进程并释放临时文件，避免启动常驻服务。为已审查的适配器设置当前用户可执行权限。只对自己的文件执行 `chmod u+x`。
5. 先把下游 CLI 替换为离线程序，执行 `node reader/adapters/verify.cjs "$HOME/bookland-offline.cjs"`。将路径换为自己准备的离线入口。验收器每个操作默认等待 12 秒。合成问题必须只引用第 7 页，排版只有标题 20、可接续行 22，不能隐藏任何块。通过只证明该组输出符合协议。再用单测覆盖登录失败、超时、取消、越界引用和格式错误。
6. 真实调用需读者同意。恢复真实入口，选对应的「Antigravity」「DeepSeek CLI」或「自定义 CLI」，先检测，再用公开样书做最小问答。验证一次取消、一次断开和重开应用后的连接状态。不要默认启动整书整理来试通道。

## 运行环境

Mac 的 JSON 适配器使用单独临时目录。可执行文件应自带可用的解释器路径。宿主使用的 PATH 如下。

```text
/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
```

若 Node 只通过 nvm 等工具安装，`#!/usr/bin/env node` 可能找不到解释器。可用 `node -p 'process.execPath'` 核对路径，给自己的适配器副本指定无空格、可执行的绝对 Node 路径作为首行解释器。下游 CLI 自身若也是脚本，同样检查其解释器。生成器在标准路径找不到当前 Node 时会写入其绝对路径，若该路径含空白或超过 250 字节则拒绝生成。不要把登录脚本或整个终端环境复制给应用。

Mac 宿主对每轮 stdout 的限制是 128 KiB，对 `status`、`ask` 和 `layout` 的适配器进程分别等待 12、120 和 180 秒。原生请求先校验网页传入的载荷，再生成带提示和 schema 的外层对象。仓库示例和生成器只接受小于 512 KiB 的外层输入。适配器程序可设置更短的超时。

## 已有生成器的约束

[生成命令](../../docs/AGENTS.md#生成-claude-code-或-kimi-适配器)只适用于 Claude Code 和 Kimi Code。不要在应用中直接选择尚未配置的 `adapter.cjs`。

- Claude Code 适配器检查安全模式、空工具列表、严格 MCP 限制、关闭斜杠命令和会话持久化等参数，并运行 `auth status`。检测失败时应检查 CLI 版本或登录。
- Kimi 适配器要求 `--stdin`、流式 JSON 和 `doctor config` 校验能力，拒绝忽略工具限制的版本。临时配置中只允许 Read，随后禁用 Read。状态检测只检查指定目录是否有凭据文件，不验证令牌是否过期。实际请求会把指定的凭据目录链接给 Kimi。进程异常终止可能留下临时会话。
- 生成器的兼容性测试使用模拟 CLI。对于真实客户端，应在本机验证参数确实生效，并检查用户配置或组织策略是否仍允许运行外部工具。任何第三方 CLI 都可能记录提示或消耗额度。
