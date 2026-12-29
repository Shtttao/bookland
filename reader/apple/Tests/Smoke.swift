import AppKit
import WebKit

// Sample the painted progress control. WebKit does not expose the actual fill
// and track of <progress> to getComputedStyle on its vendor pseudo-elements.
@MainActor
private final class ProgressProbe: NSObject, WKScriptMessageHandlerWithReply {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let view = message.webView,
              let box = message.body as? [Double], box.count == 4 else {
            return replyHandler(nil, "缺少进度条坐标")
        }
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(x: box[0], y: box[1], width: box[2], height: box[3]).integral
        guard view.bounds.contains(config.rect), !config.rect.isEmpty else {
            return replyHandler(nil, "进度条超出可见区域")
        }
        view.takeSnapshot(with: config) { image, error in
            guard let data = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: data) else {
                return replyHandler(nil, error?.localizedDescription ?? "无法截取进度条")
            }
            var rows = [[[Int]]]()
            for y in [bitmap.pixelsHigh / 4, bitmap.pixelsHigh * 3 / 4] {
                var colors = [[Int]]()
                for x in [bitmap.pixelsWide / 4, bitmap.pixelsWide * 3 / 4] {
                    guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else {
                        return replyHandler(nil, "无法读取进度条颜色")
                    }
                    let rgb = [color.redComponent, color.greenComponent, color.blueComponent]
                    colors.append(rgb.map { Int(($0 * 255).rounded()) })
                }
                rows.append(colors)
            }
            replyHandler(rows, nil)
        }
    }
}

@MainActor
enum Smoke {
    static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("FAIL \(message)\n".utf8))
        exit(1)
    }

    static var archiveURL: URL {
        guard Bundle.main.bundleIdentifier == "io.github.shtttao.bookland.smoke",
              let nonce = UUID(uuidString: CommandLine.arguments[2]) else { fail("缺少测试标识") }
        return Bundle.main.bundleURL.deletingLastPathComponent()
            .appendingPathComponent(nonce.uuidString + ".zip")
    }

    static func start(_ webView: WKWebView) {
        FileHandle.standardError.write(Data("WebKit 已载入测试页\n".utf8))
        guard Bundle.main.bundleIdentifier == "io.github.shtttao.bookland.smoke",
              webView.configuration.websiteDataStore.isPersistent else {
            fail("测试需要独立、可持久化的 WebKit 书库")
        }
        let panel = ReaderHost.makeOpenPanel(multiple: true)
        let backup = ReaderHost.makeOpenPanel(multiple: false)
        guard panel.allowsMultipleSelection, !panel.canChooseDirectories,
              panel.allowedContentTypes == [.pdf],
              !backup.allowsMultipleSelection, backup.allowedContentTypes == [.zip] else {
            fail("添加图书应只允许多选 PDF，导入书架应只允许单选 ZIP")
        }
        guard ReaderHost.zipFilename("../../unsafe/foo.zip") == "foo.zip",
              ReaderHost.zipFilename("test.pdf") == "test.pdf.zip" else {
            fail("导出名称必须限制为 ZIP 文件名")
        }
        guard let url = Bundle.main.url(forResource: "Smoke", withExtension: "js"),
              let script = try? String(contentsOf: url, encoding: .utf8),
              CommandLine.arguments.count >= 3 else {
            fail("缺少测试脚本或参数")
        }
        let fixture = CommandLine.arguments.contains("--fixture")
        let sample = URL(fileURLWithPath: "../tests/fixture.pdf")
        guard ["write", "read"].contains(CommandLine.arguments[1]) else { fail("仅支持离线验证") }
        if !fixture && CommandLine.arguments[1] == "write" {
            webView.configuration.userContentController.addScriptMessageHandler(ProgressProbe(), contentWorld: .page,
                                                                                name: "smokeProgress")
        }
        let pdf = fixture ? "" : (try? Data(contentsOf: sample))?.base64EncodedString() ?? ""
        guard fixture || !pdf.isEmpty else { fail("缺少 reader/tests/fixture.pdf") }
        var archive = ""
        if !fixture && CommandLine.arguments[1] == "read" {
            do {
                archive = try Data(contentsOf: archiveURL).base64EncodedString()
                try FileManager.default.removeItem(at: archiveURL)
            } catch { fail("未能读回测试备份。\(error.localizedDescription)") }
        }
        let scanned = URL(fileURLWithPath: "../tests/scan.pdf")
        let scan = (try? Data(contentsOf: scanned))?.base64EncodedString() ?? ""
        let args: [String: Any] = ["phase": CommandLine.arguments[1], "nonce": CommandLine.arguments[2],
                                   "fixture": fixture, "pdf": pdf, "archive": archive, "scan": scan]
        let wrapped = "try {\n" + script + "\n} catch (error) { throw Error(String(error) + '\\n' + error?.stack) }"
        webView.callAsyncJavaScript(wrapped, arguments: args, in: nil, in: .page) { result in
            switch result {
            case .failure(let error): fail(String(describing: error as NSError))
            case .success(let value):
                guard let detail = value as? String else { fail("没有测试结果") }
                print("PASS", detail)
                exit(0)
            }
        }
    }
}

// Substitute only the destination choice. The normal bridge validates,
// decodes and atomically writes the actual ZIP for the next process to read.
@MainActor
func chooseZipDestination(_ name: String, in window: NSWindow) async -> URL? {
    if name == "cancel.zip" { return nil }
    guard name.hasSuffix(".zip") else { Smoke.fail("未指定 ZIP 扩展名") }
    return Smoke.archiveURL
}

// The SMOKE build never opens a file chooser for executable programs or calls a network service.
// Return a citation only if it was actually supplied in the authorized reading context.
struct SmokeAgent: ReaderAIProvider {
    func status() async throws -> String {
        #"{"installed":true,"loggedIn":true,"version":"Offline smoke"}"#
    }

    func perform(_ request: ReaderRequest) async throws -> String {
        guard request.operation == "ask",
              let input = request.prompt.split(separator: 10).last,
              let object = try JSONSerialization.jsonObject(with: input) as? [String: Any],
              let sources = object["sources"] as? [[String:Any]],
              let page = sources.compactMap({ $0["page"] as? Int }).filter({ $0 < 4 }).min(),
              sources.allSatisfy({ ($0["page"] as? Int ?? 999) <= 4 })
        else {
            throw NSError(domain: "ShuyuSmoke", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "读到这里包含后文或缺少可引用页"])
        }
        let result = try JSONSerialization.data(withJSONObject: ["answer": "仅在样书中回复", "pages": [page]])
        return try request.validate(String(decoding: result, as: UTF8.self))
    }
}
