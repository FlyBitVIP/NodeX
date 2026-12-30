import SwiftUI
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

private let defaultWindowSize = CGSize(width: 1280, height: 720)

@main
struct NodexApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

  var body: some Scene {
    Window("Nodex", id: "main") {
      ReactNativeView(factory: appDelegate.reactNativeFactory)
        .ignoresSafeArea(.container, edges: .top)
    }
    .defaultSize(width: defaultWindowSize.width, height: defaultWindowSize.height)
    .windowStyle(.hiddenTitleBar)

    MenuBarExtra {
      NodexMenuBarActions(state: appDelegate.menuState)
    } label: {
      Image("NodexMenuBar").renderingMode(.template).accessibilityLabel("Nodex")
    }
    .menuBarExtraStyle(.menu)
  }
}

// MARK: - App Delegate

class AppDelegate: NSObject, NSApplicationDelegate {
  let menuState = NodexMenuState.shared
  private let reactNativeDelegate: ReactNativeDelegate
  let reactNativeFactory: RCTReactNativeFactory
  private var titleBarClickMonitor: Any?

  func applicationDidFinishLaunching(_ notification: Notification) {
    // 只有 Nodex 主窗口的标题栏双击由本地监听处理。单击与拖动仍交给 AppKit。
    titleBarClickMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { event in
      NodexWindowPlacement.handleTitleBarClick(event)
    }
    guard let application = notification.object as? NSApplication,
      let url = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
      let image = NSImage(contentsOf: url) else { return }
    // 运行时直接绘制透明 Logo，避免 Dock 为传统异形图标套上系统底板。
    let tile = application.dockTile
    let view = NSImageView(frame: NSRect(origin: .zero, size: tile.size))
    view.image = image
    view.imageScaling = .scaleProportionallyUpOrDown
    tile.contentView = view
    tile.display()
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    // 更新提交前已清理网络，重复清理会覆盖下次启动的连接预选。
    if NodexMacUpdater.committed { return .terminateNow }
    // Cmd+Q、Dock 退出与菜单退出共用同一条清理路径。隐藏窗口不触发退出。
    Task { @MainActor in
      do {
        try await NodexVPNController.shared.shutdown()
        sender.reply(toApplicationShouldTerminate: true)
      } catch {
        sender.reply(toApplicationShouldTerminate: false)
        _ = NodexMenuState.showWindow()
        NSAlert(error: error).runModal()
      }
    }
    return .terminateLater
  }

  func applicationWillTerminate(_ notification: Notification) {
    if let titleBarClickMonitor { NSEvent.removeMonitor(titleBarClickMonitor) }
  }

  func application(_ application: NSApplication, open urls: [URL]) {
    urls.forEach { NodexLinkInbox.put($0) }
  }

  override init() {
    let delegate = ReactNativeDelegate()
    delegate.dependencyProvider = RCTAppDependencyProvider()
    reactNativeDelegate = delegate
    reactNativeFactory = RCTReactNativeFactory(delegate: delegate)
    super.init()
  }
}

// MARK: - React Native Delegate

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {
  override func sourceURL(for bridge: RCTBridge) -> URL? {
    bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}

// MARK: - React Native SwiftUI View

struct ReactNativeView: NSViewRepresentable {
  let factory: RCTReactNativeFactory

  func makeNSView(context: Context) -> NSView {
    let container = NodexWindowContent()
    let root = factory.rootViewFactory.view(withModuleName: "Nodex")
    root.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(root)
    NSLayoutConstraint.activate([
      root.leadingAnchor.constraint(equalTo: container.leadingAnchor), root.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      root.topAnchor.constraint(equalTo: container.topAnchor), root.bottomAnchor.constraint(equalTo: container.bottomAnchor),
    ])
    return container
  }

  func updateNSView(_ nsView: NSView, context: Context) {}
}

/// 标题区的 RCTView 使用公开的 mouseDownCanMoveWindow，拖动完全留在原生鼠标事件中。
final class NodexWindowContent: NSView {
  private static let sizedWindows = NSHashTable<NSWindow>.weakObjects()

  override func viewWillMove(toWindow newWindow: NSWindow?) {
    if let window {
      NotificationCenter.default.removeObserver(self, name: NSWindow.didUpdateNotification, object: window)
      if window !== newWindow, NodexWindowPlacement.mainWindow === window {
        NodexWindowPlacement.mainWindow = nil
      }
    }
    super.viewWillMove(toWindow: newWindow)
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    guard let window = window else { return }
    NodexWindowPlacement.mainWindow = window
    // 自绘标题栏与背景铺到窗口顶部，由 React Native 统一应用主题。
    window.styleMask.formUnion([.fullSizeContentView, .miniaturizable])
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.isMovableByWindowBackground = true
    for type in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] { window.standardWindowButton(type)?.isHidden = true }

    window.isRestorable = false
    guard !Self.sizedWindows.contains(window) else { return }
    NotificationCenter.default.addObserver(self, selector: #selector(applyStartupSize(_:)),
      name: NSWindow.didUpdateNotification, object: window)
    scheduleStartupSize(for: window)
  }

  @objc private func applyStartupSize(_ notification: Notification) {
    if let window = notification.object as? NSWindow { scheduleStartupSize(for: window) }
  }

  private func scheduleStartupSize(for window: NSWindow) {
    // 首次显示时应用屏幕可用区域。后台启动时窗口也可能已经显示，但不会取得键盘焦点。
    DispatchQueue.main.async { [weak self, weak window] in
      guard let self, let window, self.window === window, !Self.sizedWindows.contains(window),
        window.isVisible, window.screen != nil, !window.styleMask.contains(.fullScreen), !window.isMiniaturized else { return }
      Self.sizedWindows.add(window)
      NotificationCenter.default.removeObserver(self, name: NSWindow.didUpdateNotification, object: window)
      NodexWindowPlacement.maximize(window)
    }
  }
}

@MainActor
enum NodexWindowPlacement {
  static weak var mainWindow: NSWindow?
  private static let restoreFrames = NSMapTable<NSWindow, NSValue>.weakToStrongObjects()
  private static let titleBarDragRegion = "nodex-window-drag-region"

  static func isTitleBarDoubleClick(_ event: NSEvent, in window: NSWindow) -> Bool {
    guard event.type == .leftMouseDown, event.clickCount == 2, event.window === window,
      !window.isMiniaturized, !window.styleMask.contains(.fullScreen), window.attachedSheet == nil,
      let content = window.contentView else { return false }
    // AppKit 的 hitTest 接收父视图坐标。由命中的子视图向上找标签，Logo 和标题文字也可双击。
    let location = content.superview?.convert(event.locationInWindow, from: nil) ?? event.locationInWindow
    var hit = content.hitTest(location)
    while let view = hit {
      if view.accessibilityIdentifier() == titleBarDragRegion { return true }
      if view === content { break }
      hit = view.superview
    }
    return false
  }

  static func handleTitleBarClick(_ event: NSEvent) -> NSEvent? {
    guard let window = mainWindow, isTitleBarDoubleClick(event, in: window) else { return event }
    toggleMaximized(window)
    return nil
  }

  static func isMaximized(_ window: NSWindow) -> Bool {
    if window.styleMask.contains(.fullScreen) { return true }
    guard let area = window.screen?.visibleFrame else { return false }
    let frame = window.frame
    return [abs(frame.minX - area.minX), abs(frame.minY - area.minY),
            abs(frame.maxX - area.maxX), abs(frame.maxY - area.maxY)].allSatisfy { $0 <= 1 }
  }

  static func maximize(_ window: NSWindow) {
    guard let area = (window.screen ?? NSScreen.main)?.visibleFrame, !isMaximized(window) else { return }
    restoreFrames.setObject(NSValue(rect: window.frame), forKey: window)
    window.setFrame(area, display: true)
  }

  static func toggleMaximized(_ window: NSWindow) {
    guard !window.isMiniaturized else { return }
    if window.styleMask.contains(.fullScreen) {
      window.toggleFullScreen(nil)
      return
    }
    guard let area = (window.screen ?? NSScreen.main)?.visibleFrame else { return }
    guard isMaximized(window) else { maximize(window); return }
    // 还原到当前屏幕能容纳的普通尺寸，避免移到较小屏幕后有一部分窗口落在屏幕外。
    let saved = restoreFrames.object(forKey: window)?.rectValue
    var width = min(saved?.width ?? defaultWindowSize.width, area.width)
    var height = min(saved?.height ?? defaultWindowSize.height, area.height)
    if width >= area.width - 1 && height >= area.height - 1 {
      width = min(defaultWindowSize.width, area.width * 0.9)
      height = min(defaultWindowSize.height, area.height * 0.9)
    }
    let x = min(max(saved?.minX ?? area.midX - width / 2, area.minX), area.maxX - width)
    let y = min(max(saved?.minY ?? area.midY - height / 2, area.minY), area.maxY - height)
    window.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
  }
}
