import AppKit
import UniformTypeIdentifiers
import WebKit

extension ReaderHost {
    static func makeOpenPanel(multiple: Bool) -> NSOpenPanel {
        let panel = NSOpenPanel()
        // WKOpenPanelParameters only exposes the multiple and directory flags.
        // The bundled page has a multiple PDF input and a single ZIP input.
        panel.title = multiple ? "导入 PDF 图书" : "导入书架备份"
        panel.prompt = "导入"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = multiple
        panel.allowedContentTypes = multiple ? [.pdf] : [.zip]
        return panel
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        guard let window = webView.window, frame.isMainFrame else { return completionHandler(nil) }
        let panel = Self.makeOpenPanel(multiple: parameters.allowsMultipleSelection)
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func saveZip(_ data: Data, name: String, from view: WKWebView, reply: @escaping Reply) {
        guard let window = view.window else { return reply("cancel", "") }
        Task {
            guard let url = await chooseZipDestination(name, in: window) else { return reply("cancel", "") }
            do {
                try await Task.detached(priority: .userInitiated) {
                    try data.write(to: url, options: .atomic)
                }.value
                reply("ok", "")
            } catch {
                reply("", "无法保存备份。\(error.localizedDescription)")
            }
        }
    }

    private func dialog(_ message: String, cancel: Bool = true) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = "书屿"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        if cancel { alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}" }
        return alert
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        guard let window = webView.window else { return completionHandler() }
        dialog(message, cancel: false).beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        guard let window = webView.window else { return completionHandler(false) }
        dialog(message).beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor (String?) -> Void) {
        guard let window = webView.window else { return completionHandler(nil) }
        let alert = dialog(prompt)
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 290, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) {
            completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }
}
