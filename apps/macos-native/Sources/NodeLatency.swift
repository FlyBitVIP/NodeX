import Foundation

/// 一次节点延迟测试的结果；按订阅保存，只有 revision / 测速地址 / 超时都匹配时才在界面展示。
struct NativeNodeLatency: Codable, Equatable {
  var delayMs: Int?
  var failed: Bool
  var message: String?
  var testedAt: Date
  var profileId: String
  var revision: String
  var url: String
  var timeoutMs: Int
}

enum NodeLatencyState: Equatable {
  case untested
  case testing
  case success(Int)
  case failed(String?)
}

enum NodeLatencyDefaults {
  static let url = "https://www.gstatic.com/generate_204"
  static let timeoutMs = 5000
  static let concurrency = 4
  static let timeoutRange = 1000...30000

  private static let infoMarkers = ["到期时间", "已用", "总共", "剩余流量", "套餐", "过期时间", "流量重置", "官网地址", "剩余", "重置时间"]

  /// 信息伪节点、链式节点生成的内部辅助节点不参与测速展示。
  static func isTestableNode(_ name: String) -> Bool {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    if trimmed.hasPrefix("__nodex_chain_hop_") { return false }
    if infoMarkers.contains(where: { trimmed.contains($0) }) { return false }
    return true
  }

  /// 校验并规范化测速设置；返回错误文案，nil 表示成功。
  static func normalizeSettings(url rawURL: String, timeout rawTimeout: String) -> (url: String, timeoutMs: Int, error: String?) {
    let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
    let finalURL = trimmed.isEmpty ? url : trimmed
    guard let parsed = URL(string: finalURL), let scheme = parsed.scheme?.lowercased(), ["http", "https"].contains(scheme), parsed.host != nil, finalURL.utf8.count <= 2048 else {
      return (finalURL, timeoutMs, "测速网址需为有效的 http/https 地址")
    }
    let timeoutTrimmed = rawTimeout.trimmingCharacters(in: .whitespacesAndNewlines)
    let value = timeoutTrimmed.isEmpty ? timeoutMs : (Int(timeoutTrimmed) ?? -1)
    guard timeoutRange.contains(value) else {
      return (finalURL, timeoutMs, "测速超时需为 \(timeoutRange.lowerBound)–\(timeoutRange.upperBound) 毫秒")
    }
    return (finalURL, value, nil)
  }
}

/// 批量/单节点测速执行器：只调用内核 core.delay，不持有 UI 状态；结果由 CoreStore 统一保存。
enum NativeNodeLatencyTester {
  static func measure(name: String, profileId: String, revision: String, instanceId: String, url: String, timeoutMs: Int) async -> NativeNodeLatency {
    let payload: [String: Any] = [
      "name": name, "expectedRevision": revision, "expectedInstanceId": instanceId,
      "url": url, "timeout": timeoutMs,
    ]
    do {
      let raw = try await NodexVPNController.shared.request("core.delay", payload)
      let delay = ((raw as? [String: Any])?["delay"] as? NSNumber)?.intValue
        ?? ((raw as? [String: Any])?["delay"] as? Int)
      guard let delay, delay >= 0 else {
        return NativeNodeLatency(delayMs: nil, failed: true, message: "内核未返回有效测速结果", testedAt: Date(), profileId: profileId, revision: revision, url: url, timeoutMs: timeoutMs)
      }
      return NativeNodeLatency(delayMs: delay, failed: false, message: nil, testedAt: Date(), profileId: profileId, revision: revision, url: url, timeoutMs: timeoutMs)
    } catch {
      let message: String
      if let native = error as? NodexNativeError { message = native.message } else { message = error.localizedDescription }
      return NativeNodeLatency(delayMs: nil, failed: true, message: message, testedAt: Date(), profileId: profileId, revision: revision, url: url, timeoutMs: timeoutMs)
    }
  }
}
