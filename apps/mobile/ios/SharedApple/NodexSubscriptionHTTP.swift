import Foundation

/// iOS 直连 HTTPS 使用系统 DNS、NAT64、TLS 和 HTTP 协商。运行中由隧道扩展发起，
/// 停核时由宿主发起。每次请求使用独立会话，避免导入订阅时携带网页 Cookie 或走系统代理。
final class NodexSubscriptionHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private static let limit = 10 * 1024 * 1024
  private static let headerNames = ["api-type", "api-url", "profile-title", "profile-update-interval",
    "profile-web-page-url", "subscription-userinfo", "content-disposition"]
  private var continuation: CheckedContinuation<[String: Any], Error>?
  private var response: HTTPURLResponse?
  private var body = Data()
  private var failure: Error?
  private var redirects = 0

  static func handles(_ payload: [String: Any]) -> Bool {
    guard payload["route"] as? String == "direct", let text = payload["url"] as? String else { return false }
    return URLComponents(string: text)?.scheme?.lowercased() == "https"
  }

  static func download(_ payload: [String: Any]) async throws -> [String: Any] {
    guard let address = payload["url"] as? String, let url = URL(string: address), valid(url),
      let agent = payload["userAgent"] as? String, agent.utf8.count <= 512,
      agent.rangeOfCharacter(from: .newlines) == nil else {
      throw NodexNativeError(code: "INVALID_URL", message: "订阅地址或请求头无效")
    }
    let timeout = payload["timeout"] as? Int ?? 5000
    guard (1...2_147_483_647).contains(timeout) else {
      throw NodexNativeError(code: "INVALID_REQUEST", message: "订阅超时时间无效")
    }
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = Double(timeout) / 1000
    config.timeoutIntervalForResource = config.timeoutIntervalForRequest
    config.waitsForConnectivity = false
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.connectionProxyDictionary = ["HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0,
      "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0]
    let delegate = NodexSubscriptionHTTP()
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: config.timeoutIntervalForRequest)
    request.setValue(agent, forHTTPHeaderField: "User-Agent")
    request.setValue("nodex", forHTTPHeaderField: "Sec-App-Name")
    request.setValue("application/yaml,text/yaml,text/plain,application/octet-stream", forHTTPHeaderField: "Accept")
    return try await withCheckedThrowingContinuation { continuation in
      delegate.continuation = continuation
      let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
      session.dataTask(with: request).resume()
      session.finishTasksAndInvalidate()
    }
  }

  private static func valid(_ url: URL) -> Bool {
    url.scheme?.lowercased() == "https" && url.host?.isEmpty == false && url.user == nil && url.password == nil
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    guard redirects < 5, let target = request.url, Self.valid(target) else {
      failure = NodexNativeError(code: "SUBSCRIPTION_REDIRECT", message: "订阅跳转地址无效或跳转次数过多")
      completionHandler(nil)
      return
    }
    redirects += 1
    var next = request
    next.setValue(nil, forHTTPHeaderField: "Referer")
    for name in ["User-Agent", "Sec-App-Name", "Accept"] {
      next.setValue(task.originalRequest?.value(forHTTPHeaderField: name), forHTTPHeaderField: name)
    }
    completionHandler(next)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = response as? HTTPURLResponse else {
      failure = NodexNativeError(code: "SUBSCRIPTION_NETWORK", message: "服务器响应无效")
      completionHandler(.cancel)
      return
    }
    self.response = http
    if !(200..<300).contains(http.statusCode) { completionHandler(.cancel); return }
    if http.expectedContentLength > Self.limit {
      failure = tooLarge
      completionHandler(.cancel)
      return
    }
    completionHandler(.allow)
  }

  private var tooLarge: Error { NodexNativeError(code: "CONTENT_TOO_LARGE", message: "订阅内容超过 10 MiB") }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard failure == nil, data.count <= Self.limit - body.count else {
      failure = tooLarge
      dataTask.cancel()
      return
    }
    body.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let continuation else { return }
    self.continuation = nil
    if let failure { continuation.resume(throwing: failure); return }
    if let response, !(200..<300).contains(response.statusCode) {
      continuation.resume(returning: ["status": response.statusCode])
      return
    }
    if let error { continuation.resume(throwing: Self.networkError(error)); return }
    guard let response, let text = String(data: body, encoding: .utf8) else {
      continuation.resume(throwing: NodexNativeError(code: "SUBSCRIPTION_ENCODING", message: "服务器返回的订阅不是有效的 UTF-8 文本"))
      return
    }
    var headers: [String: String] = [:]
    for name in Self.headerNames { headers[name] = response.value(forHTTPHeaderField: name) }
    NSLog("Nodex 订阅 HTTPS 下载完成，HTTP %ld，%ld 字节", response.statusCode, body.count)
    continuation.resume(returning: ["status": response.statusCode, "text": text, "headers": headers])
  }

  private static func networkError(_ error: Error) -> NodexNativeError {
    let cause = error as NSError
    guard cause.domain == NSURLErrorDomain else { return NodexNativeError(code: "SUBSCRIPTION_NETWORK", message: "网络连接失败") }
    let message: String
    switch URLError.Code(rawValue: cause.code) {
    case .timedOut: return NodexNativeError(code: "SUBSCRIPTION_TIMEOUT", message: "请求超时")
    case .cannotFindHost, .dnsLookupFailed: message = "DNS 解析失败"
    case .cannotConnectToHost: message = "无法连接订阅服务器"
    case .networkConnectionLost: message = "与订阅服务器的连接已中断"
    case .notConnectedToInternet, .dataNotAllowed: message = "当前网络不可用"
    case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
      .serverCertificateNotYetValid: message = "TLS 证书验证失败"
    case .secureConnectionFailed: message = "TLS 握手失败"
    default: message = "连接或协议错误"
    }
    // 仅记录系统错误号，防止包含令牌的原始 URL 进入诊断日志。
    NSLog("Nodex 订阅 HTTPS 连接失败，系统错误码 %ld", cause.code)
    return NodexNativeError(code: "SUBSCRIPTION_NETWORK", message: message)
  }
}
