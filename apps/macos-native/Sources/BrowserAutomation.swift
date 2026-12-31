import AppKit
import Foundation

/// 支持通过 AppleScript 读取当前标签页 URL 的浏览器。
struct BrowserAutomationTarget: Identifiable {
  let bundleId: String
  let name: String
  let scriptName: String
  let command: String
  var id: String { bundleId }

  static let supported: [BrowserAutomationTarget] = [
    BrowserAutomationTarget(bundleId: "com.apple.safari", name: "Safari", scriptName: "Safari", command: "get URL of current tab of front window"),
    BrowserAutomationTarget(bundleId: "com.google.Chrome", name: "Google Chrome", scriptName: "Google Chrome", command: "get URL of active tab of front window"),
    BrowserAutomationTarget(bundleId: "com.microsoft.edgemac", name: "Microsoft Edge", scriptName: "Microsoft Edge", command: "get URL of active tab of front window"),
    BrowserAutomationTarget(bundleId: "company.thebrowser.Browser", name: "Arc", scriptName: "Arc", command: "get URL of active tab of front window"),
    BrowserAutomationTarget(bundleId: "com.brave.Browser", name: "Brave Browser", scriptName: "Brave Browser", command: "get URL of active tab of front window"),
  ]

  static func target(bundleId: String, appName: String) -> BrowserAutomationTarget? {
    let lowerBundle = bundleId.lowercased()
    if let exact = supported.first(where: { $0.bundleId.lowercased() == lowerBundle }) { return exact }
    let lowerName = appName.lowercased()
    if lowerName.contains("safari") { return supported[0] }
    if lowerName.contains("chrome") { return supported[1] }
    if lowerName.contains("edge") { return supported[2] }
    if lowerName == "arc" || lowerName.contains("arc ") { return supported[3] }
    if lowerName.contains("brave") { return supported[4] }
    return nil
  }
}

struct BrowserAutomationResult {
  let url: String?
  let denied: Bool
  let errorText: String?
}

enum BrowserAutomationRunner {
  /// 在后台运行 osascript，避免阻塞界面。首次调用由 macOS 弹系统自动化授权；拒绝后系统不会再弹，调用方应记住 denied 状态不再自动请求。
  static func run(_ target: BrowserAutomationTarget) async -> BrowserAutomationResult {
    let script = "tell application \"\(target.scriptName)\" to \(target.command)"
    return await Task.detached(priority: .utility) { () -> BrowserAutomationResult in
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
      process.arguments = ["-e", script]
      let outPipe = Pipe()
      let errPipe = Pipe()
      process.standardOutput = outPipe
      process.standardError = errPipe
      do {
        try process.run()
        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        if process.terminationStatus == 0 {
          let value = String(data: outData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
          return BrowserAutomationResult(url: (value?.isEmpty == false ? value : nil), denied: false, errorText: nil)
        }
        let errorText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let lower = errorText.lowercased()
        let denied = lower.contains("not authorized") || lower.contains("not allowed") || lower.contains("-1743") || errorText.contains("不允许") || errorText.contains("未授权")
        return BrowserAutomationResult(url: nil, denied: denied, errorText: errorText.isEmpty ? "osascript 退出码 \(process.terminationStatus)" : errorText)
      } catch {
        return BrowserAutomationResult(url: nil, denied: false, errorText: error.localizedDescription)
      }
    }.value
  }
}
