import Foundation

@main struct AIPluginTests {
    static let ask = """
    {"question":"小船在哪里停着？","selection":"","history":[],"scope":"只读到这里",
     "sources":[{"page":7,"text":"今天天气很好。"},{"page":7,"text":"一条木船停在柳树下。"}]}
    """
    static let layout = """
    {"blocks":[{"id":1,"page":7,"text":"第三章 渡口","heading":false},
    {"id":2,"page":7,"text":"船夫拿起扫","heading":false},
    {"id":3,"page":7,"text":"帚，开始清扫。","heading":false}]}
    """

    // Re-enter this test process in place of a model to exercise real pipes, policy and cancellation.
    static func fakeCodex() throws {
        let args = CommandLine.arguments
        let blocked = args[0].hasSuffix("/unsafe-codex")
        if args.contains("features") {
            precondition(FileHandle.standardInput.readDataToEndOfFile().isEmpty)
            for index in args.indices where args[index] == "--disable" {
                let key = args[index + 1]
                print(key, "stable", blocked && key == "shell_tool" ? "true" : "false")
            }
            return
        }
        if args.contains("--version") || args.contains("login") {
            precondition(FileHandle.standardInput.readDataToEndOfFile().isEmpty)
            print("codex-cli test")
            return
        }
        if blocked {
            // Leave proof even if validation rejects the result after dispatch.
            try Data().write(to: URL(fileURLWithPath: args[0] + ".called"))
        }
        for key in ["--ephemeral", "--ignore-user-config", "--no-subagents", "--no-read-memories",
                    "shell_tool", "plugins", "hooks", "apps", "--json"] {
            precondition(args.contains(key))
        }
        precondition(args.last == "-" && !args.joined().contains("小船"))
        precondition(args[args.firstIndex(of: "--sandbox")! + 1] == "read-only")
        precondition(args[args.firstIndex(of: "--web-search")! + 1] == "disabled")
        let work = try FileManager.default.contentsOfDirectory(atPath: ".")
        precondition(work.isEmpty)
        let schema = try Data(contentsOf: URL(fileURLWithPath: args[args.firstIndex(of: "--output-schema")! + 1]))
        let prompt = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
        if prompt.contains("cancel-probe") { sleep(8); return }
        let chat = String(decoding: schema, as: UTF8.self).contains("pages")
        precondition(chat ? prompt.contains("小船") : prompt.contains("清扫"))
        let response = chat ? #"{"answer":"柳树下","pages":[7]}"# : #"{"headings":[1],"joins":[3],"hide":[]}"#
        let event: [String: Any] = ["type": "item.completed", "item": ["type": "agent_message", "text": response]]
        FileHandle.standardError.write(Data(repeating: 65, count: 100000))
        print(String(decoding: try JSONSerialization.data(withJSONObject: event), as: UTF8.self))
        if prompt.contains("failed-turn-probe") {
            print(#"{"type":"turn.failed","error":{"message":"private snippet"}}"#)
        }
    }

    static func fakeAdapter() throws {
        precondition(CommandLine.arguments.count == 1)
        let bytes = FileHandle.standardInput.readDataToEndOfFile()
        let obj = try JSONSerialization.jsonObject(with: bytes) as! [String: Any]
        precondition(obj.count == 4 && obj["version"] as? Int == 1)
        let prompt = obj["prompt"] as! String
        let schema = obj["schema"] as! [String: Any]
        switch obj["op"] as? String {
        case "status":
            precondition(prompt.isEmpty && schema.isEmpty)
            print(#"{"installed":true,"loggedIn":true,"version":"shim 1"}"#)
        case "ask":
            precondition((schema["required"] as? [String])?.contains("pages") == true)
            if prompt.contains("cancel-probe") { sleep(8); return }
            if prompt.contains("source-probe") {
                print(#"{"answer":"private fragment","pages":[99]}"#)
                return
            }
            if prompt.contains("failure-probe") {
                FileHandle.standardError.write(Data("private fragment".utf8))
                exit(1)
            }
            if prompt.contains("overrun-probe") {
                print(#"{"answer":"invalid","pages":[7]}"# + String(repeating: " ", count: 180000))
                return
            }
            precondition(prompt.contains("小船"))
            print(#"{"answer":"柳树下","pages":[7]}"#)
        case "layout":
            precondition(prompt.contains("渡口"))
            print(#"{"headings":[1],"joins":[3],"hide":[]}"#)
        default: preconditionFailure()
        }
    }

    static func exerciseAdapter(_ prompt: ReaderRequest,_ plan: ReaderRequest) async throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent("ShuyuShim-" + UUID().uuidString)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: folder) }
        let url = folder.appendingPathComponent("中文 适配器")
        try fm.copyItem(at: URL(fileURLWithPath: CommandLine.arguments[0]), to: url)
        let adapter = JSONAdapter(executable: url)
        let status = try await adapter.status()
        precondition(status.contains("shim 1") && !status.contains(url.path))
        let reply = try await adapter.perform(prompt)
        let result = try await adapter.perform(plan)
        precondition(reply.contains("柳树下") && result.contains("[3]"))
        for probe in ["failure", "source", "overrun"] {
            let request = try ReaderRequest("ask", ask.replacingOccurrences(of: "小船", with: probe + "-probe"))
            do {
                _ = try await adapter.perform(request)
                preconditionFailure("采用了失败、越界或超长结果")
            } catch {
                precondition(!error.localizedDescription.contains("private fragment"))
            }
        }
        let cancel = try ReaderRequest("ask", ask.replacingOccurrences(of: "小船", with: "cancel-probe"))
        let slow = Task { try await adapter.perform(cancel) }
        try await Task.sleep(for: .milliseconds(200))
        slow.cancel()
        do {
            _ = try await slow.value
            preconditionFailure("取消后仍然返回结果")
        } catch is CancellationError {}
    }

    static func exerciseBlockedCLI(_ prompt: ReaderRequest, _ plans: ReaderRequest) async throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent("AIProbe-" + UUID().uuidString)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: folder) }
        let unsafe = folder.appendingPathComponent("unsafe-codex")
        try fm.copyItem(at: URL(fileURLWithPath: CommandLine.arguments[0]), to: unsafe)
        let test = CodexClient(testExecutable: unsafe)
        for request in [nil, prompt, plans] as [ReaderRequest?] {
            do {
                if let request { _ = try await test.perform(request) }
                else { _ = try await test.status() }
                throw NSError(domain: "不兼容 CLI 未被拦截", code: 1)
            } catch {
                guard error.localizedDescription.contains("版本不兼容") else { throw error }
            }
        }
        precondition(!fm.fileExists(atPath: unsafe.path + ".called"))
    }

    static func exercisePipes(_ prompt: ReaderRequest, _ plans: ReaderRequest) async throws {
        let test = CodexClient(testExecutable: URL(fileURLWithPath: CommandLine.arguments[0]))
        async let answer = test.perform(prompt)
        async let plan = test.perform(plans)
        let results = try await (answer, plan)
        precondition(results.0.contains("柳树下") && results.1.contains("[3]"))
        // A launcher may exit successfully even though the turn failed after a valid-looking message.
        let failed = try ReaderRequest("layout", layout.replacingOccurrences(of: "渡口", with: "failed-turn-probe"))
        do {
            _ = try await test.perform(failed)
            throw NSError(domain: "ShuyuTest", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "已失败的回合仍然采纳了之前生成的排版结果"
            ])
        } catch {
            guard error.localizedDescription.contains("回合失败"),
                  !error.localizedDescription.contains("private snippet") else { throw error }
        }
        let cancel = try ReaderRequest("ask", ask.replacingOccurrences(of: "小船", with: "cancel-probe"))
        let start = ContinuousClock.now
        let slow = Task { try await test.perform(cancel) }
        try await Task.sleep(for: .milliseconds(250))
        slow.cancel()
        do {
            _ = try await slow.value
            preconditionFailure("取消后仍然返回结果")
        } catch is CancellationError {
            precondition(start.duration(to: .now) < .seconds(4))
        }
    }

    static func exerciseAPI(_ prompt: ReaderRequest, _ plan: ReaderRequest) async throws {
        let fake = "test-not-a-key"
        let model = "test-model"
        let client = try DeepSeekClient(key: fake, model: model) { request in
            precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + fake)
            if request.url?.absoluteString == "https://api.deepseek.com/models" {
                precondition(request.httpMethod == "GET" && request.httpBody == nil)
                return (200,Data(#"{"data":[{"id":"test-model"}]}"#.utf8))
            }
            precondition(request.url?.absoluteString == "https://api.deepseek.com/chat/completions")
            precondition(request.httpMethod == "POST")
            let input = request.httpBody!
            precondition(!String(decoding: input, as: UTF8.self).contains(fake))
            let obj = try JSONSerialization.jsonObject(with: input) as! [String: Any]
            precondition(obj["model"] as? String == model && obj["tools"] == nil)
            precondition((obj["response_format"] as? [String:String])?["type"] == "json_object")
            let messages = obj["messages"] as! [[String:String]]
            let text = messages.last!["content"]!
            let output = text.contains("小船") ? #"{"answer":"在柳树下","pages":[7]}"# :
                #"{"headings":[1],"joins":[3],"hide":[]}"#
            let bytes = try JSONSerialization.data(withJSONObject: [
                "choices": [["finish_reason":"stop", "message": ["content":output]]] ])
            return (200,bytes)
        }
        let status = try await client.status()
        let reply = try await client.perform(prompt)
        let result = try await client.perform(plan)
        precondition(status.contains(model) && !status.contains(fake))
        precondition(reply.contains("在柳树下") && result.contains("[3]"))
        for code in [302, 401, 429, 500, 200] {
            let corrupt = try DeepSeekClient(key: fake, model: model) { _ in
                return (code, Data("private response".utf8))
            }
            do {
                _ = try await corrupt.perform(prompt)
                preconditionFailure("接受了错误的 API 响应")
            } catch {
                precondition(!error.localizedDescription.contains("private response"))
                precondition(!error.localizedDescription.contains(fake))
            }
        }
        precondition((try? DeepSeekClient(key:"fake\nX: test", model:model)) == nil)
        precondition((try? DeepSeekClient(key:fake, model:"")) == nil)
    }

    @MainActor static func exerciseBridge() async throws {
        let plugin = AIPlugin()
        let target = URL(fileURLWithPath: CommandLine.arguments[0])
        plugin.testChoice = { provider in
            if provider == "antigravity" { throw CancellationError() }
            return CodexClient(testExecutable: target)
        }
        func send(_ provider: String, _ op: String, _ payload: String, session: String = "",
                  id: String = UUID().uuidString) async -> (String, String) {
            await withCheckedContinuation { continuation in
                plugin.receive(["provider": provider, "op": op, "payload": payload, "session": session], id: id) { result, error in
                    continuation.resume(returning: (result, error))
                }
            }
        }
        let pending = await send("antigravity", "status", "{}")
        let path = await send("/bin/sh", "configure", "{}")
        let malformed = await send("codex", "ask", "{}", id: "invalid-id")
        let unknown = await send("codex", "shell", "{}")
        let cancelled = await send("codex", "cancel", #"{"id":"unknown"}"#)
        let forged = await send("codex", "ask", ask, session: UUID().uuidString)
        for reply in [pending, path, malformed, unknown, forged] {
            precondition(reply.0.isEmpty && !reply.1.isEmpty)
        }
        precondition(cancelled == ("{}", ""))
        func connect(_ name: String) async throws -> String {
            let result = await send(name, "configure", "{}")
            precondition(result.1.isEmpty && !result.0.contains(target.path))
            let info = try JSONSerialization.jsonObject(with: Data(result.0.utf8)) as! [String: Any]
            let token = info["session"] as! String
            precondition(info["configured"] as? Bool == true && UUID(uuidString: token) != nil)
            return token
        }
        let token = try await connect("codex")
        let wrong = await send("kimi", "ask", ask, session: token)
        let noSession = await send("codex", "ask", ask)
        let aborted = await send("antigravity", "configure", "{}")
        for reply in [wrong, noSession, aborted] { precondition(reply.0.isEmpty && !reply.1.isEmpty) }
        let answer = await send("codex", "ask", ask, session: token)
        precondition(answer.0.contains("柳树下"))
        let oldRequest = ["provider": "codex", "op": "ask", "session":token,
                          "payload": ask.replacingOccurrences(of: "小船", with: "cancel-probe")]
        let (responses, sink) = AsyncStream<(String, String)>.makeStream()
        plugin.receive(oldRequest, id: UUID().uuidString) { result, error in
            sink.yield((result, error))
            sink.finish()
        }
        let replacement = try await connect("codex")
        precondition(token != replacement)
        for await reply in responses {
            precondition(reply.0.isEmpty && reply.1.contains("停止"))
        }
        let stale = await send("codex", "ask", ask, session: token)
        precondition(stale.0.isEmpty && !stale.1.isEmpty)
        let off = await send("codex", "disconnect", "{}", session: replacement)
        precondition(off == ("{}", ""))
        let revoked = await send("codex", "ask", ask, session: replacement)
        precondition(revoked.0.isEmpty && !revoked.1.isEmpty)
    }

    static func main() async {
        do {
            if CommandLine.arguments[0].hasSuffix("/中文 适配器") { return try fakeAdapter() }
            if CommandLine.arguments.dropFirst().contains(where: { ["exec", "features", "--version", "login"].contains($0) }) {
                return try fakeCodex()
            }
            let prompt = try ReaderRequest("ask", ask)
            let body = #"{"answer":"柳树下","pages":[7]}"#
            let accepted = try prompt.validate(body)
            precondition(accepted.contains("柳树下"))
            let deduped = try prompt.validate(#"{"answer":"a","pages":[7,7]}"#)
            precondition(deduped.contains("[7]"))
            precondition((try? prompt.validate(#"{"answer":"a","pages":[8]}"#)) == nil)
            let plans = try ReaderRequest("layout", layout)
            let plan = try plans.validate(#"{"headings":[1],"joins":[3],"hide":[]}"#)
            precondition(plan.contains("joins"))
            precondition((try? plans.validate(#"{"headings":[1],"joins":[3,3],"hide":[]}"#)) == nil)
            precondition((try? plans.validate(#"{"headings":[4],"joins":[],"hide":[]}"#)) == nil)
            precondition((try? plans.validate(#"{"headings":[],"joins":[],"hide":[],"text":"alter"}"#)) == nil)
            precondition((try? ReaderRequest("layout", "{}")) == nil)
            precondition((try? ReaderRequest("shell", "{}")) == nil)
            precondition((try? ReaderRequest("ask", String(repeating: "中", count: 60000))) == nil)
            let event = #"{"type":"item.completed","item":{"type":"agent_message","text":"hello"}}"#
            let forbidden = #"{"type":"item.started","item":{"type":"command_execution"}}"#
            let warning = #"{"type":"item.completed","item":{"type":"error","severity":"warning"}}"#
            let final = try CodexClient.lastMessage(Data((warning + "\n" + event).utf8))
            precondition(final == "hello")
            precondition((try? CodexClient.lastMessage(Data((forbidden + "\n" + event).utf8))) == nil)
            print("PASS 请求与结果校验、来源页码、结构化排版、工具事件拦截")
            try await exerciseBlockedCLI(prompt, plans)
            print("PASS 工具开关异常时，登录检测提示不兼容，问答与排版均未发送正文")
            try await exercisePipes(prompt, plans)
            print("PASS 独立工作区、并发进程、标准流、失败回合拒绝旧结果、限制选项及取消")
            try await exerciseAdapter(prompt, plans)
            print("PASS 适配器握手、问答、排版、越界引用、超长输出、错误脱敏和取消")
            try await exerciseAPI(prompt, plans)
            print("PASS DeepSeek 固定地址、模型检测、密钥约束、问答、排版和异常脱敏（模拟网络）")
            try await exerciseBridge()
            print("PASS 默认禁止、用户选择、取消保留旧会话、切换中止旧请求、错误插件与旧授权拒绝、断开")
        } catch {
            print("FAIL", error.localizedDescription)
            exit(1)
        }
    }
}
