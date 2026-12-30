import CryptoKit
import Foundation

/// 站点基址同时决定可内嵌的路径和登录数据分区。两个订阅即便使用同一域名，也分别登录。
struct NodexPortalSite {
  enum Destination { case page, browser, install, blocked }
  let entry: URL
  let partition: UUID
  private let origin: URLComponents
  private let prefix: String

  init?(_ encoded: String) {
    guard let values = try? JSONDecoder().decode([String].self, from: Data(encoded.utf8)),
      values.count == 2, !values[0].isEmpty, values[0].count <= 256,
      var base = URLComponents(string: values[1]), Self.safeWeb(base), Self.safePath(base),
      base.query == nil, base.fragment == nil else { return nil }
    while base.path.hasSuffix("/") { base.path.removeLast() }
    origin = base
    prefix = base.path
    base.path += "/portal"
    base.queryItems = [URLQueryItem(name: "nodex-client", value: "1")]
    guard let url = base.url else { return nil }
    entry = url
    let digest = Array(SHA256.hash(data: Data((values[0] + "\0" + values[1]).utf8)).prefix(16))
    partition = digest.withUnsafeBufferPointer { NSUUID(uuidBytes: $0.baseAddress!) as UUID }
  }

  func destination(_ url: URL) -> Destination {
    guard url.absoluteString.utf8.count <= 16384,
      let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return .blocked }
    let scheme = parts.scheme?.lowercased()
    if scheme == "nodex" || scheme == "clash" {
      return parts.host?.lowercased() == "install-config" && parts.user == nil && parts.password == nil &&
        parts.port == nil && ["", "/"].contains(parts.percentEncodedPath) && parts.fragment == nil ? .install : .blocked
    }
    guard Self.safeWeb(parts), Self.safePath(parts) else { return .blocked }
    guard scheme == origin.scheme?.lowercased(), parts.host?.lowercased() == origin.host?.lowercased(),
      Self.port(parts) == Self.port(origin), prefix.isEmpty || parts.path == prefix || parts.path.hasPrefix(prefix + "/")
      else { return .browser }
    let checkout = prefix + "/api/guest/client-checkout/"
    if parts.path.hasPrefix(checkout), parts.query == nil, parts.fragment == nil {
      let ticket = parts.path.dropFirst(checkout.count)
      if ticket.count == 64 && ticket.allSatisfy({ "0123456789abcdef".contains($0) }) { return .browser }
    }
    return .page
  }

  private static func port(_ parts: URLComponents) -> Int {
    parts.port ?? (parts.scheme?.lowercased() == "https" ? 443 : 80)
  }

  private static func safeWeb(_ parts: URLComponents) -> Bool {
    ["https", "http"].contains(parts.scheme?.lowercased() ?? "") && parts.host?.isEmpty == false &&
      parts.user == nil && parts.password == nil && (1...65535).contains(port(parts))
  }

  private static func safePath(_ parts: URLComponents) -> Bool {
    parts.percentEncodedPath.range(of: "%(2f|5c|25|00)", options: [.caseInsensitive, .regularExpression]) == nil &&
      parts.path.rangeOfCharacter(from: .controlCharacters) == nil && !parts.path.contains("\\") &&
      !parts.path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
  }
}
