import Foundation
import Vision
import WebKit

/// Both targets open the same self-contained page. WebKit retains this object
/// through its script handlers. Do not retain the web view from here.
@MainActor
final class ReaderHost: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKUIDelegate {
    private let page: URL
    private let debug: Bool
    var onLoad: ((WKWebView) -> Void)?
    private let library = LocalLibrary()
    private let ai = AIPlugin()
    private let bookWorker = BookWorker()

    init(page: URL, debug: Bool) {
        self.page = page
        self.debug = debug
    }

    func makeWebView() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let controller = config.userContentController
        controller.add(self, name: "ocr")
        controller.add(self, name: "saveZip")
        // Let the book queue keep committing checkpoints when the window is idle.
        config.preferences.inactiveSchedulingPolicy = .none
        // Advertise the native optical proofing service only to our own Mac page.
        // A maintenance launch can prioritize one cached book without changing
        // the saved setting, starting a remote session or importing anything.
        var only = ""
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--proofread-book"), i+1 < args.count,
           args[i+1].utf8.count == 64, args[i+1].allSatisfy({ $0.isASCII && $0.isHexDigit }) {
            only = args[i+1].lowercased()
        }
        var choices = ""
        if !only.isEmpty, let i = args.firstIndex(of:"--proof-choices"), i+1 < args.count {
            // Bounded, explicitly requested local file. Do not interpret the file
            // as source code, follow symlinks, or evaluate commands from it.
            let url=URL(fileURLWithPath:args[i+1]).standardizedFileURL
            if let a=try? FileManager.default.attributesOfItem(atPath:url.path),
               a[.type] as? FileAttributeType == .typeRegular,
               (a[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
               let size=(a[.size] as? NSNumber)?.intValue, (1...524288).contains(size),
               let file=try? FileHandle(forReadingFrom:url) {
                defer {try? file.close()}
                if let data=try? file.read(upToCount:524289), data.count==size {
                    choices=data.base64EncodedString()
                }
            }
        }
        let configScript = "window.shuyuProofConfig=Object.freeze({externalAI:true,desktop:true,agentSetup:true,only:'\(only)',choices:'\(choices)'});"
        controller.addUserScript(WKUserScript(source:configScript,injectionTime:.atDocumentStart,forMainFrameOnly:true))
        controller.add(self, name: "library")
        controller.add(self, name: "bookWorker")
        controller.add(self, name: "ai")
        if debug {
            controller.add(self, name: "log")
            let script = """
            const sendLog = text => window.webkit.messageHandlers.log.postMessage(text);
            for (const name of ["log", "info", "warn", "error"]) {
                const original = console[name].bind(console);
                console[name] = (...args) => {
                    original(...args);
                    sendLog(name + " " + args.map(String).join(" ").slice(0, 2048));
                };
            }
            window.addEventListener("error", e => sendLog(e.message + " at line " + e.lineno));
            window.addEventListener("unhandledrejection", e => sendLog("Promise " + e.reason));
            """
            controller.addUserScript(WKUserScript(source: "(() => {\(script)})();",
                                                  injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.isInspectable = debug
        view.allowsLinkPreview = false
        view.loadFileURL(page, allowingReadAccessTo: page)
        return view
    }

    private func isReaderPage(_ url: URL?) -> Bool {
        guard let url, url.isFileURL else { return false }
        return url.standardizedFileURL.path == page.standardizedFileURL.path
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let allowed = action.targetFrame?.isMainFrame == true && isReaderPage(action.request.url)
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        onLoad?(webView)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        library.reset()
        bookWorker.stop()
        ai.stopAll()
    }


    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        library.reset()
        bookWorker.stop()
        ai.stopAll()
        webView.loadFileURL(page, allowingReadAccessTo: page)
    }

    typealias Reply = @MainActor (String, String) -> Void

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let view = message.webView,
              isReaderPage(view.url), isReaderPage(message.frameInfo.request.url) else { return }
        if message.name == "log", debug, let text = message.body as? String {
            FileHandle.standardError.write(Data("[书屿] \(text)\n".utf8))
            return
        }
        guard let body = message.body as? [String: Any], let id = body["id"] as? String else { return }
        let reply: Reply = { [weak view] result, error in
            // Structured arguments keep quotes, newlines and OCR output out of executable code.
            view?.callAsyncJavaScript("window.nativeResult(id, result, error)",
                                      arguments: ["id": id, "result": result, "error": error],
                                      in: nil, in: .page, completionHandler: nil)
        }
        if message.name == "library" {
            library.receive(body,from:view,reply:reply)
            return
        }
        if message.name == "bookWorker" {
            bookWorker.receive(body, id: id, reply: reply)
            return
        }
        if message.name == "ai" {
            ai.receive(body, id: id, reply: reply)
            return
        }
        guard let encoded = body["data"] as? String, !encoded.isEmpty else {
            return reply("", "缺少文件内容。")
        }
        switch message.name {
        case "saveZip":
            let name = Self.zipFilename(body["name"] as? String ?? "书屿备份.zip")
            Task {
                let bytes = await Task.detached(priority: .userInitiated) {
                    Data(base64Encoded: encoded)
                }.value
                guard let bytes, bytes.starts(with: [0x50, 0x4B, 0x03, 0x04])
                        || bytes.starts(with: [0x50, 0x4B, 0x05, 0x06]) else {
                    return reply("", "备份内容无效，请重新导出。")
                }
                saveZip(bytes, name: name, from: view, reply: reply)
            }
        case "ocr":
            Task {
                do {
                    let text = try await Task.detached(priority: .userInitiated) {
                        try Self.recognize(encoded)
                    }.value
                    reply(text, "")
                } catch {
                    reply("", "本机文字识别失败。\(error.localizedDescription)")
                }
            }
        default:
            reply("", "不支持的操作。")
        }
    }

    static func zipFilename(_ name: String) -> String {
        let leaf = (name as NSString).lastPathComponent
            .components(separatedBy: CharacterSet.controlCharacters.union(.init(charactersIn: ":/\\")))
            .joined(separator: "_").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !leaf.isEmpty, !leaf.hasPrefix(".") else { return "书屿备份.zip" }
        return leaf.lowercased().hasSuffix(".zip") ? leaf : leaf + ".zip"
    }

    nonisolated private static func recognize(_ base64: String) throws -> String {
        guard let data = Data(base64Encoded: base64), !data.isEmpty else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.usesLanguageCorrection = true
        try VNImageRequestHandler(data: data, options: [:]).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            .joined(separator: "\n")
    }
}
