import UIKit
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  var window: UIWindow?

  var reactNativeDelegate: ReactNativeDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = RCTReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

    let shortcut = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem
    let handledShortcut = shortcut.map { NodexMobileShortcutInbox.receive($0) } ?? false
    if let url = launchOptions?[.url] as? URL { _ = openURL(url) }
    window = UIWindow(frame: UIScreen.main.bounds)

    factory.startReactNative(
      withModuleName: "Nodex",
      in: window,
      initialProperties: ["nodexBackgroundLaunch": application.applicationState == .background],
      launchOptions: launchOptions
    )
    // 冷启动已将操作入队，避免系统随后又发送同一个快捷操作。
    return !handledShortcut
  }

  func application(_ application: UIApplication, open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
    openURL(url)
  }

  func application(_ application: UIApplication, performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void) {
    completionHandler(NodexMobileShortcutInbox.receive(shortcutItem))
  }

  private func openURL(_ url: URL) -> Bool {
    NodexMobileShortcutInbox.receiveNavigation(url) || NodexLinkInbox.put(url)
  }

  @MainActor static func activePresenter() -> UIViewController? {
    let application = UIApplication.shared
    let scenes = application.connectedScenes.compactMap { $0 as? UIWindowScene }
      .filter { $0.activationState == .foregroundActive }
    // 当前宿主由 AppDelegate 直接管理窗口，未启用 Scene 时使用宿主窗口。
    let window = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
      ?? (application.delegate as? AppDelegate)?.window
    guard var controller = window?.rootViewController else { return nil }
    while let presented = controller.presentedViewController { controller = presented }
    return controller
  }
}

/// 系统回调可先到达，JS 恢复完成后从宿主领取。公开 URL 只接受页面导航。
@MainActor
enum NodexMobileShortcutInbox {
  private struct Request {
    let action: String
    let id = UUID().uuidString
    let created = ProcessInfo.processInfo.systemUptime
  }
  private static var pending: [Request] = []

  static func receive(_ item: UIApplicationShortcutItem) -> Bool {
    switch item.type {
    case "nodex.shortcut.scan": return put("scan")
    case "nodex.shortcut.connect": return put("connect")
    case "nodex.shortcut.disconnect": return put("disconnect")
    case "nodex.shortcut.more": return put("more")
    default: return false
    }
  }

  static func receiveNavigation(_ url: URL) -> Bool {
    guard url.scheme == "nodex", url.host == "open", url.query == nil, url.fragment == nil,
      url.user == nil, url.password == nil, url.port == nil else { return false }
    switch url.path {
    case "/home": return put("home")
    case "/nodes": return put("nodes")
    case "/profiles": return put("profiles")
    default: return false
    }
  }

  private static func put(_ action: String) -> Bool {
    // 只保留最近的少量用户操作。重新启动进程时不重放先前的连接命令。
    discardExpired()
    if pending.count >= 16 { pending.removeFirst() }
    pending.append(Request(action: action))
    NotificationCenter.default.post(name: Notification.Name("NodexMobileShortcutRequested"), object: nil)
    return true
  }

  static func take() -> Any {
    discardExpired()
    guard !pending.isEmpty else { return NSNull() }
    let request = pending.removeFirst()
    return ["id": request.id, "action": request.action]
  }

  private static func discardExpired() {
    let now = ProcessInfo.processInfo.systemUptime
    pending.removeAll { now - $0.created >= 60 }
  }
}

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {
  override func sourceURL(for bridge: RCTBridge) -> URL? {
    self.bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
