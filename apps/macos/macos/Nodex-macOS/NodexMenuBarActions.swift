import SwiftUI

/// 菜单使用共享的 trayFlags，选中状态由控制器返回的内核、模式和登录启动状态决定。
@MainActor
final class NodexMenuState: NSObject, ObservableObject {
  static let shared = NodexMenuState()
  @Published private(set) var flags = 0
  @Published private(set) var busy = false
  private var mainWindowVisible: Bool?

  private override init() {
    super.init()
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(readFlags(_:)), name: .init("NodexTrayFlags"), object: nil)
    center.addObserver(self, selector: #selector(didFinish(_:)), name: .init("NodexTrayFinished"), object: nil)
    // Cmd+H 作用于整个应用，标题栏的关闭按钮只隐藏窗口，最小化又有独立的通知。
    for name in [NSApplication.didHideNotification, NSApplication.didUnhideNotification,
                 NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification,
                 NSWindow.didChangeOcclusionStateNotification, NSWindow.didBecomeKeyNotification] {
      center.addObserver(self, selector: #selector(visibilityChanged(_:)), name: name, object: nil)
    }
  }

  @objc private func visibilityChanged(_ note: Notification) {
    if let source = note.object as? NSWindow, source !== NodexWindowPlacement.mainWindow { return }
    syncWindowVisibility()
  }

  func syncWindowVisibility() {
    guard let window = NodexWindowPlacement.mainWindow else { return }
    // 被别的窗口挡住或失去焦点时 isVisible 仍为 true。只识别真正的隐藏与恢复。
    let visible = window.isVisible && !window.isMiniaturized && !NSApp.isHidden
    guard let previous = mainWindowVisible else {
      // 首次显示由客户端启动检查负责，初始布局阶段的不可见状态不算隐藏。
      if visible || NSApp.isHidden || window.isMiniaturized { mainWindowVisible = visible }
      return
    }
    guard previous != visible else { return }
    mainWindowVisible = visible
    NotificationCenter.default.post(name: .init(visible ? "NodexWindowRestored" : "NodexWindowHidden"), object: nil)
  }

  @objc private func readFlags(_ note: Notification) {
    flags = (note.object as? NSNumber)?.intValue ?? 0
    // 后台启动时主窗口可能已显示但从未成为键盘焦点，挂载菜单时补采初始状态。
    if mainWindowVisible == nil { syncWindowVisibility() }
  }

  @objc private func didFinish(_ note: Notification) {
    busy = false
    if (note.object as? NSNumber)?.boolValue == true { _ = Self.showWindow() }
  }

  static func showWindow() -> Bool {
    // 已被遮挡的窗口执行 orderOut 时可能没有遮挡变化，菜单唤醒前再核对一次。
    shared.syncWindowVisibility()
    NSApp.activate(ignoringOtherApps: true)
    guard let window = NodexWindowPlacement.mainWindow else { return false }
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    shared.syncWindowVisibility()
    return true
  }

  func has(_ mask: Int) -> Bool { flags & mask != 0 }

  func request(_ action: String) {
    guard !busy else { return }
    busy = true
    NotificationCenter.default.post(name: .init("NodexTrayCommand"), object: action)
  }
}

struct NodexMenuBarActions: View {
  @Environment(\.openWindow) private var openWindow
  @ObservedObject var state: NodexMenuState

  var body: some View {
    Button("显示") { if !NodexMenuState.showWindow() { openWindow(id: "main") } }
    Button(state.has(1) ? "停止" : "启动") { state.request(state.has(1) ? "stop" : "start") }
      .disabled(state.busy || !state.has(2))
    Divider()
    mode("规则", "rule", 8)
    mode("全局", "global", 16)
    mode("直连", "direct", 32)
    Divider()
    Toggle("自启动", isOn: Binding(get: { state.has(128) }, set: { state.request($0 ? "autoOn" : "autoOff") }))
      .disabled(state.busy || !state.has(64))
    Divider()
    // 由 AppDelegate 先保存两个开关的实际状态，再断开连接。
    Button("退出") { NSApp.terminate(nil) }.disabled(state.busy || state.has(512))
  }

  private func mode(_ title: String, _ action: String, _ flag: Int) -> some View {
    Toggle(title, isOn: Binding(get: { state.has(flag) }, set: { _ in state.request(action) }))
      .disabled(state.busy || !state.has(4))
  }
}
