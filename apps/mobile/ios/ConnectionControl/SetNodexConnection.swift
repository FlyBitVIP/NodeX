import AppIntents
import Foundation

/// 同一个意图编入宿主和组件。系统在后台唤醒宿主，只有需要弹出首次 VPN 授权时才请求前台。
@available(iOS 17.0, *)
protocol NodexBackgroundIntent: AppIntent {}

@available(iOS 17.0, *)
extension NodexBackgroundIntent {
  static var openAppWhenRun: Bool { false }
  static var isDiscoverable: Bool { false }
  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }
}

@available(iOS 18.0, *)
struct SetNodexConnection: SetValueIntent, NodexBackgroundIntent {
  static var title: LocalizedStringResource = "切换 Nodex 连接"
  @Parameter(title: "连接") var value: Bool

  @MainActor func perform() async throws -> some IntentResult {
    #if !NODEX_CONTROL_EXTENSION
    try await applyPower(value, intent: self)
    #else
    throw widgetHostUnavailable()
    #endif
    return .result()
  }
}

@available(iOS 17.0, *)
struct SetNodexWidgetConnection: NodexBackgroundIntent {
  static var title: LocalizedStringResource = "设置 Nodex 连接"
  @Parameter(title: "连接") var value: Bool
  init() {}
  init(_ value: Bool) { self.value = value }

  @MainActor func perform() async throws -> some IntentResult {
    #if !NODEX_CONTROL_EXTENSION
    try await applyPower(value, intent: self)
    #else
    throw widgetHostUnavailable()
    #endif
    return .result()
  }
}

@available(iOS 17.0, *)
enum NodexWidgetAction: String, AppEnum {
  case rule, global, direct
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "出站模式"
  static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
    .rule: "规则", .global: "全局", .direct: "直连",
  ]
}

#if NODEX_CONTROL_EXTENSION
/// 刷新只编入小组件扩展。即使宿主冷启动也无需打开订阅、启动内核或进行网络请求。
@available(iOS 17.0, *)
struct RefreshNodexWidgetState: AppIntent {
  static let title: LocalizedStringResource = "刷新网速和连接状态"
  static let openAppWhenRun = false
  static let isDiscoverable = false
  func perform() async throws -> some IntentResult {
    if (try? NodexControlPresence.active()) == true {
      let started = Date()
      NodexWidgetData.requestTrafficSample()
      for _ in 0..<8 {
        if let traffic = NodexWidgetData.traffic(), traffic.sampledAt >= started { break }
        try await Task.sleep(nanoseconds: 100_000_000)
      }
    }
    NodexControlRefresh.reloadHomeWidget()
    return .result()
  }
}
#endif

@available(iOS 17.0, *)
struct PerformNodexWidgetAction: NodexBackgroundIntent {
  static var title: LocalizedStringResource = "操作 Nodex 小组件"
  @Parameter(title: "操作") var action: NodexWidgetAction
  init() {}
  init(_ action: NodexWidgetAction) { self.action = action }

  @MainActor func perform() async throws -> some IntentResult {
    #if !NODEX_CONTROL_EXTENSION
    defer { NodexControlRefresh.reload() }
    try await NodexControlRequests.shared.submit(action: action.rawValue)
    #else
    throw widgetHostUnavailable()
    #endif
    return .result()
  }
}

// 扩展只描述按钮，宿主注册可后台执行的处理器并持有 VPN 授权。
#if !NODEX_CONTROL_EXTENSION
@available(iOS 18.0, *)
extension SetNodexConnection: ForegroundContinuableIntent {}
@available(iOS 17.0, *)
extension SetNodexWidgetConnection: ForegroundContinuableIntent {}
@available(iOS 17.0, *)
extension PerformNodexWidgetAction: ForegroundContinuableIntent {}
#endif

#if NODEX_CONTROL_EXTENSION
private func widgetHostUnavailable() -> NSError {
  NSError(domain: "Nodex.Widget", code: 1, userInfo: [NSLocalizedDescriptionKey: "系统未能唤醒 Nodex，请解锁后重试"])
}
#else
@available(iOS 17.0, *)
@MainActor private func applyPower(_ enabled: Bool, intent: some ForegroundContinuableIntent) async throws {
  defer { NodexControlRefresh.reload() }
  if enabled, try await NodexVPNController.shared.widgetNeedsVpnPermission() {
    try await intent.requestToContinueInForeground("需要允许 Nodex 添加 VPN 配置，继续后请在系统提示中点「允许」。")
  }
  try await NodexControlRequests.shared.submit(enabled)
}
#endif
