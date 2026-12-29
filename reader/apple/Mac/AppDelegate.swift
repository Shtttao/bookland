import AppKit
import WebKit

@main @MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow?

    static func main() {
        signal(SIGPIPE, SIG_IGN)
        if CommandLine.arguments.count == 3 && CommandLine.arguments[1]=="--document-service" {
            DocumentService.run(URL(fileURLWithPath:CommandLine.arguments[2]))
        }
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        #if SMOKE
        app.setActivationPolicy(.accessory)
        #else
        app.setActivationPolicy(.regular)
        #endif
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html") else {
            let alert = NSAlert()
            alert.messageText = "Bookland缺少阅读页面，请重新构建应用。"
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        #if SMOKE
        let host = ReaderHost(page: page, debug: true)
        host.onLoad = Smoke.start
        // Smoke-only watchdog covers both imports and their pressure waits.
        let timeout = CommandLine.arguments.contains("--live") ? 460.0 : 330.0
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { Smoke.fail("等待页面或原生回调超时") }
        #else
        let host = ReaderHost(page: page, debug: CommandLine.arguments.contains("--debug"))
        if CommandLine.arguments.contains("--debug") {
            host.onLoad = { webView in
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    let bounds = webView.bounds
                    let visible = webView.window?.occlusionState.contains(.visible) == true
                    webView.evaluateJavaScript("[window.shuyuReady,window.shuyuError,innerWidth,innerHeight,document.visibilityState,document.querySelectorAll('.book,.sample').length]") { result, error in
                        let detail = "Frame \(bounds), visible \(visible), content \(String(describing: result)), error \(String(describing: error))\n"
                        FileHandle.standardError.write(Data(detail.utf8))
                    }
                }
            }
        }
        #endif
        let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        let size = NSSize(width: min(1320, screen.width * 0.92), height: min(920, screen.height * 0.92))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        self.window = window
        window.isReleasedWhenClosed = false
        window.title = "Bookland"
        window.titlebarSeparatorStyle = .none
        window.minSize = NSSize(width: 680, height: 500)
        window.center()
        let reader = host.makeWebView()
        window.contentView = reader
        #if SMOKE
        // WebKit suspends requestAnimationFrame in hidden windows. PDF.js
        // needs a live canvas. Keep the test window unobtrusive and non-key.
        window.alphaValue = 0.12
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        #else
        configureMenus()
        window.setFrameAutosaveName("ShuyuReader")
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(reader)
        NSApp.activate(ignoringOtherApps: true)
        #endif
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    @objc private func askBook() {
        (window?.contentView as? WKWebView)?.evaluateJavaScript("window.shuyuAsk?.()")
    }
    @objc private func pluginSettings() {
        (window?.contentView as? WKWebView)?.evaluateJavaScript("window.shuyuPlugins?.()")
    }

    private func configureMenus() {
        let bar = NSMenu()
        NSApp.mainMenu = bar
        func menu(_ title: String) -> NSMenu {
            let parent = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let sub = NSMenu(title: title)
            bar.addItem(parent)
            parent.submenu = sub
            return sub
        }
        let app = menu("Bookland")
        app.addItem(withTitle: "关于Bookland", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "隐藏Bookland", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "退出Bookland", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = menu("编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let read = menu("阅读")
        read.addItem(withTitle: "显示或收起问书", action: #selector(askBook), keyEquivalent: "j").target = self
        read.addItem(withTitle: "AI 插件…", action: #selector(pluginSettings), keyEquivalent: ",").target = self
        let window = menu("窗口")
        window.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(withTitle: "切换全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
            .keyEquivalentModifierMask = [.control, .command]
        window.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = window
    }
}
