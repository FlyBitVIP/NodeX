import Foundation
import CoreFoundation

struct NodexWidgetPowerRequest: Codable {
  let id: UUID
  let enabled: Bool
  let createdAt: Date
}

struct NodexWidgetPresentation: Codable, Equatable {
  // 缓存中的 nodeName 可能记录模式名称，节点字段仅记录订阅节点。
  let selectedNode: String?
  var profileId: String?
  let profileName: String?
  let group: String?
  let mode: String?
  var quota: NodexWidgetQuota?
}

/// 宿主按订阅页的单位格式化，缓存缺少可选字段时仅显示可用数据。
struct NodexWidgetQuota: Codable, Equatable {
  let upload: String
  let download: String
  let remaining: String

  init?(_ raw: Any?) {
    guard let values = raw as? [String: String] else { return nil }
    func value(_ key: String) -> String { String((values[key] ?? "—").prefix(32)) }
    upload = value("upload")
    download = value("download")
    remaining = value("remaining")
  }
}

struct NodexWidgetTraffic: Codable {
  let up: Int64
  let down: Int64
  let selectedNode: String?
  let presentedNode: String?
  let profileId: String?
  let mode: String?
  let group: String?
  let sampledAt: Date

  init(_ result: [String: Any], presentation: NodexWidgetPresentation?, sampledAt: Date = Date()) {
    up = max(0, (result["up"] as? NSNumber)?.int64Value ?? 0)
    down = max(0, (result["down"] as? NSNumber)?.int64Value ?? 0)
    selectedNode = NodexWidgetData.displayName(result["selectedNode"])
    presentedNode = presentation?.selectedNode
    profileId = presentation?.profileId
    mode = NodexWidgetData.displayMode(result["mode"])
    group = presentation?.group
    self.sampledAt = sampledAt
  }

  func hasSameRates(as other: Self) -> Bool { up == other.up && down == other.down }
  func hasSameRoute(as other: Self) -> Bool {
    selectedNode == other.selectedNode && mode == other.mode && group == other.group
      && profileId == other.profileId && presentedNode == other.presentedNode
  }

  /// 节点或订阅刚切换时，旧隧道样本不能覆盖新的标题。组内自动故障转移仍可在后台更新。
  func matches(_ presentation: NodexWidgetPresentation?) -> Bool {
    profileId == presentation?.profileId && group == presentation?.group && presentedNode == presentation?.selectedNode
  }

  // 速率保鲜时间从实际采样时刻起算，不能因重新构造小组件条目而延后。
  private var ratesExpireAt: Date { sampledAt.addingTimeInterval(60) }

  func hasCurrentRates(at date: Date) -> Bool {
    date >= sampledAt.addingTimeInterval(-5) && date < ratesExpireAt
  }

  /// 展示与失效条目共用判定，切换订阅时不能把旧节点网速拼到新节点上。
  func ratesExpiration(matching presentation: NodexWidgetPresentation?, at date: Date) -> Date? {
    matches(presentation) && hasCurrentRates(at: date) ? ratesExpireAt : nil
  }
}

/// 宿主写显示名称，当前隧道写流量数据。两个进程分别原子替换各自的小文件。
enum NodexWidgetData {
  static let kind = "Nodex.HomeConnection"
  private static let presentationFile = "widget-presentation.json"
  private static let trafficFile = "widget-traffic.json"
  private static let powerFile = "widget-power.json"
  static let sampleNotification = "app.nodex.widget.sample"

  static func requestTrafficSample() {
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
      CFNotificationName(rawValue: sampleNotification as CFString), nil, nil, true)
  }

  /// 电源键只把明确的开/关写进本团队的 App Group，立即返回给 WidgetKit。实际连接及授权由前台应用完成。
  static func enqueuePower(_ enabled: Bool) throws {
    try write(NodexWidgetPowerRequest(id: UUID(), enabled: enabled, createdAt: Date()), to: powerFile)
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
      CFNotificationName(rawValue: "app.nodex.widget.power" as CFString), nil, nil, true)
  }

  /// 原子领取后再解码；重复唤醒或同时点击不会重放旧指令。未及时打开应用时丢弃过期意图。
  static func claimPower() -> NodexWidgetPowerRequest? {
    guard let url = try? file(powerFile) else { return nil }
    let claimed = url.deletingLastPathComponent().appendingPathComponent("widget-power-" + UUID().uuidString)
    do { try FileManager.default.moveItem(at: url, to: claimed) } catch { return nil }
    defer { try? FileManager.default.removeItem(at: claimed) }
    guard let data = try? Data(contentsOf: claimed), data.count <= 1024,
      let intent = try? JSONDecoder().decode(NodexWidgetPowerRequest.self, from: data),
      (0...60).contains(Date().timeIntervalSince(intent.createdAt)) else { return nil }
    return intent
  }

  static func displayName(_ raw: Any?) -> String? {
    guard let value = raw as? String else { return nil }
    let compact = value.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    return compact.isEmpty ? nil : String(compact.prefix(96))
  }

  static func displayMode(_ raw: Any?) -> String? {
    (raw as? String).flatMap { ["rule", "global", "direct"].contains($0) ? $0 : nil }
  }

  static func storePresentation(_ payload: [String: Any]) throws -> Bool {
    let group = (payload["group"] as? String).flatMap { !$0.isEmpty && $0.utf8.count <= 512 ? $0 : nil }
    let value = NodexWidgetPresentation(selectedNode: displayName(payload["nodeName"]), profileId: payload["profileId"] as? String,
      profileName: displayName(payload["profileName"]), group: group, mode: displayMode(payload["mode"]),
      quota: NodexWidgetQuota(payload["quota"]))
    if presentation() == value { return false }
    try write(value, to: presentationFile)
    return true
  }

  static func presentation() -> NodexWidgetPresentation? { read(presentationFile) }

  /// 启停隧道会清理文件。路由在当前隧道内持续有效，只有瞬时网速需要按采样时间失效。
  static func lastTunnelSample() -> NodexWidgetTraffic? { read(trafficFile) }

  static func traffic(now: Date = Date()) -> NodexWidgetTraffic? {
    guard let value = lastTunnelSample(), value.hasCurrentRates(at: now) else { return nil }
    return value
  }

  static func storeTraffic(_ value: NodexWidgetTraffic) throws { try write(value, to: trafficFile) }

  static func clearTraffic() {
    if let url = try? file(trafficFile) { try? FileManager.default.removeItem(at: url) }
  }

  private static func read<Value: Decodable>(_ name: String) -> Value? {
    guard let url = try? file(name), let source = try? Data(contentsOf: url), source.count <= 4096 else { return nil }
    return try? JSONDecoder().decode(Value.self, from: source)
  }

  private static func write<Value: Encodable>(_ value: Value, to name: String) throws {
    try JSONEncoder().encode(value).write(to: file(name), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  private static func file(_ name: String) throws -> URL {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "NodexAppGroup") as? String,
      group.hasPrefix("group."), !group.contains("$("),
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      throw CocoaError(.fileNoSuchFile)
    }
    return container.appendingPathComponent(name)
  }
}
