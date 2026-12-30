import React
import WebKit
#if os(macOS)
import AppKit
typealias NodexPortalPlatformView = NSView
#else
import UIKit
typealias NodexPortalPlatformView = UIView
#endif

@objc(NodexPortalViewManager)
final class NodexPortalViewManager: RCTViewManager {
  override static func requiresMainQueueSetup() -> Bool { true }
  override func view() -> NodexPortalPlatformView! { NodexPortalView() }
}

/// 只向 RN 报告导航意图。订阅导入和浏览器跳转由用户在应用内确认，网页本身没有原生桥接权限。
final class NodexPortalView: NodexPortalPlatformView, WKNavigationDelegate {
  @objc var site: String = "" { didSet { scheduleLoad() } }
  @objc var userAgent: String = "" { didSet { scheduleLoad() } }
  @objc var onPortalState: RCTDirectEventBlock? { didSet { scheduleLoad() } }
  @objc var dark: Bool = false { didSet { if oldValue != dark { applyTheme() } } }
  @objc var navigation: String? {
    didSet {
      guard let navigation, navigation != oldValue else { return }
      if navigation.hasPrefix("back:"), web?.canGoBack == true { web?.goBack() }
      if navigation.hasPrefix("reload:") { web?.reload() }
    }
  }
  private var sitePolicy: NodexPortalSite?
  private var web: WKWebView?
  private var loadedSite: String?
  private var loadedAgent: String?
  private var scheduled = false
  // iOS 16 没有按 UUID 持久化的数据仓库；在当前进程内仍按订阅保留独立的会话。
  private static var olderStores: [UUID: WKWebsiteDataStore] = [:]

  private func scheduleLoad() {
    guard !scheduled else { return }
    scheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.scheduled = false
      self.loadSite()
    }
  }

  private func loadSite() {
    guard onPortalState != nil, !site.isEmpty, !userAgent.isEmpty,
      site != loadedSite || userAgent != loadedAgent else { return }
    web?.navigationDelegate = nil
    web?.stopLoading()
    web?.removeFromSuperview()
    web = nil
    loadedSite = site
    loadedAgent = userAgent
    sitePolicy = NodexPortalSite(site)
    guard let policy = sitePolicy else { emit("error", "订阅没有有效的用户中心地址"); return }
    let config = WKWebViewConfiguration()
    if #available(iOS 17.0, macOS 14.0, *) {
      config.websiteDataStore = WKWebsiteDataStore(forIdentifier: policy.partition)
    } else {
      let store = Self.olderStores[policy.partition] ?? WKWebsiteDataStore.nonPersistent()
      Self.olderStores[policy.partition] = store
      config.websiteDataStore = store
    }
    let browser = WKWebView(frame: bounds, configuration: config)
    #if os(macOS)
    browser.autoresizingMask = [.width, .height]
    #else
    browser.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    #endif
    browser.customUserAgent = userAgent
    browser.allowsBackForwardNavigationGestures = true
    browser.navigationDelegate = self
    web = browser
    addSubview(browser)
    applyTheme()
    browser.load(URLRequest(url: policy.entry))
  }

  private var themeScript: String {
    let scheme = dark ? "dark" : "light"
    return "if(window.__NODEX_COLOR_SCHEME__!=='\(scheme)'){window.__NODEX_COLOR_SCHEME__='\(scheme)';window.dispatchEvent(new Event('nodex-color-scheme'));}"
  }

  private func applyTheme() {
    guard let web else { return }
    #if os(macOS)
    web.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    #else
    web.overrideUserInterfaceStyle = dark ? .dark : .light
    #endif
    let scripts = web.configuration.userContentController
    scripts.removeAllUserScripts()
    scripts.addUserScript(WKUserScript(source: themeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    web.evaluateJavaScript(themeScript, completionHandler: nil)
  }

  private func emit(_ kind: String, _ value: String = "") {
    onPortalState?(["kind": kind, "value": value, "canGoBack": web?.canGoBack ?? false])
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard webView === web, let url = action.request.url, let policy = sitePolicy else { decisionHandler(.cancel); return }
    let target = policy.destination(url)
    if action.targetFrame?.isMainFrame == false {
      // 验证码等子框架可以加载网络页面，不能自行触发用户中心以外的客户端操作。
      decisionHandler(target == .page || target == .browser ? .allow : .cancel)
      return
    }
    switch target {
    case .page:
      if action.targetFrame == nil { decisionHandler(.cancel); webView.load(action.request) }
      else { decisionHandler(.allow) }
    case .browser, .install:
      decisionHandler(.cancel)
      if action.sourceFrame.isMainFrame { emit(target == .browser ? "browser" : "import", url.absoluteString) }
    case .blocked: decisionHandler(.cancel)
    }
  }

  func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    guard webView === web else { decisionHandler(.cancel); return }
    if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
      decisionHandler(.cancel)
      emit("error", "用户中心返回 HTTP \(http.statusCode)")
    } else { decisionHandler(.allow) }
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    if webView === web { emit("loading") }
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    if webView === web { emit("ready") }
  }
  private func failed(_ view: WKWebView, _ error: Error) {
    let cause = error as NSError
    if view === web && !(cause.domain == NSURLErrorDomain && cause.code == NSURLErrorCancelled) &&
      !(cause.domain == "WebKitErrorDomain" && cause.code == 102) { emit("error", cause.localizedDescription) }
  }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(webView, error) }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(webView, error) }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    if webView === web { emit("error", "用户中心网页进程已结束，请重试") }
  }
}
