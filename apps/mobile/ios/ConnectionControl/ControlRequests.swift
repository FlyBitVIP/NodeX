import Foundation

/// 只在宿主进程中排队。冷启动先保存请求，等 JS 完成恢复再领取。热启动会同时发唤醒事件。
/// 领取一次后由同一 ID 回报结果，超时、取消及迟到的完成消息不会影响下一次点击。
@MainActor
final class NodexControlRequests {
  static let shared = NodexControlRequests()
  static let didRequest = Notification.Name("NodexVpnControlRequested")
  private struct Request {
    let id: String
    let enabled: Bool?
    let action: String?
    var claimed = false
    let timeout: Task<Void, Never>
    let result: CheckedContinuation<Void, Error>?
  }
  private var request: Request?

  func submit(_ enabled: Bool) async throws {
    try await submit(enabled: enabled, action: nil)
  }

  /// 切换模式走应用的同一个控制器，以沿用当前订阅、节点选择和配置覆写。
  func submit(action: String) async throws {
    try await submit(enabled: nil, action: action)
  }

  private func submit(enabled: Bool?, action: String?) async throws {
    guard request == nil else {
      throw NodexNativeError(code: "CONTROL_BUSY", message: "上一次连接操作仍在进行")
    }
    let id = UUID().uuidString
    try await withTaskCancellationHandler(operation: {
      try Task.checkCancellation()
      try await withCheckedThrowingContinuation { (result: CheckedContinuation<Void, Error>) in
        begin(id, enabled: enabled, action: action, result: result)
        NotificationCenter.default.post(name: Self.didRequest, object: nil)
      }
    }, onCancel: {
      Task { @MainActor in self.finish(id, error: "系统已取消本次操作") }
    })
  }

  private func begin(_ id: String, enabled: Bool?, action: String? = nil, result: CheckedContinuation<Void, Error>?) {
    let timeout = Task {
      do { try await Task.sleep(nanoseconds: 60_000_000_000) } catch { return }
      finish(id, error: "等待 Nodex 响应超时，请打开应用查看连接状态")
    }
    request = Request(id: id, enabled: enabled, action: action, timeout: timeout, result: result)
  }

  func take() -> Any {
    if request == nil, let widget = NodexWidgetData.claimPower() {
      begin(widget.id.uuidString, enabled: widget.enabled, result: nil)
    }
    guard let current = request, !current.claimed else { return NSNull() }
    request?.claimed = true
    var payload: [String: Any] = ["id": current.id, "widget": current.result == nil]
    if let enabled = current.enabled { payload["enabled"] = enabled }
    if let action = current.action { payload["action"] = action }
    return payload
  }

  func finish(_ id: String, error: String?) {
    guard let current = request, current.id == id else { return }
    request = nil
    current.timeout.cancel()
    if let error, !error.isEmpty {
      current.result?.resume(throwing: NodexNativeError(code: "CONTROL_FAILED", message: error))
    } else {
      current.result?.resume()
    }
  }

  func accepts(_ id: String, enabled: Bool) -> Bool {
    guard let current = request else { return false }
    return current.id == id && current.claimed && current.enabled == enabled
  }

  /// 首页启动有时只返回“已受理”。仍持有本次请求直到系统确认，避免后一次点击与确认交错。
  func complete(_ id: String, error: String?) async -> String? {
    guard let current = request, current.id == id, current.claimed else { return nil }
    do {
      if let enabled = current.enabled, error?.isEmpty != false {
        try await NodexVPNController.shared.confirmSystemConnection(enabled, id: id)
      }
      finish(id, error: error)
      return error
    } catch let failure {
      finish(id, error: failure.localizedDescription)
      return failure.localizedDescription
    }
  }
}
