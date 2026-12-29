import AppKit
import UniformTypeIdentifiers

@MainActor
func chooseZipDestination(_ name: String, in window: NSWindow) async -> URL? {
    let panel = NSSavePanel()
    panel.title = "导出书屿备份"
    panel.nameFieldStringValue = name
    panel.canCreateDirectories = true
    panel.allowedContentTypes = [.zip]
    guard await panel.beginSheetModal(for: window) == .OK else { return nil }
    return panel.url
}
