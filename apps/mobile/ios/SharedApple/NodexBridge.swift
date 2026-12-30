import Foundation
import ImageIO
import React
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
import ServiceManagement
#else
import UIKit
#endif

/// React Native 只使用字符串 JSON；不会把 JS 窗口、组件或主题生命周期绑定到系统 VPN。
@objc(NodexBridge)
final class NodexBridge: NSObject {
  private static let storageQueue = DispatchQueue(label: "nodex.apple.storage")
  private let store = NodexSecureStore()
  private var filePickerOpen = false
  #if os(iOS)
  private var documentPicker: NodexDocumentPicker?
  private var scanning = false
  private var exportingMitmCertificate = false
  #endif

  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc(invoke:payload:resolver:rejecter:)
  func invoke(_ method: String, payload source: String,
    resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    do {
      let payload = method == "configBackup.exportFile"
        ? try NodexJSON.dictionary(source, maxBytes: 48 * 1024 * 1024) : try NodexJSON.dictionary(source)
      // 配置读写和旧设置迁移共用串行队列，避免大文件操作阻塞主线程或与恢复流程交错。
      if let operation = StorageOperation(rawValue: method) {
        Self.storageQueue.async {
          do { resolve(NodexJSON.success(try self.performStorage(operation, payload))) }
          catch { resolve(NodexJSON.failure(error)) }
        }
        return
      }
      Task { @MainActor in
        do { resolve(NodexJSON.success(try await self.perform(method, payload))) }
        catch { resolve(NodexJSON.failure(error)) }
      }
    } catch { resolve(NodexJSON.failure(error)) }
  }

  private enum StorageOperation: String {
    case read = "storage.get"
    case write = "storage.set"
    case recover = "storage.recover"
    case legacy = "settings.legacy.get"
  }

  private func performStorage(_ operation: StorageOperation, _ payload: [String: Any]) throws -> [String: Any] {
    func storageKey() throws -> String {
      try NodexJSON.required(payload["key"], label: "存储键")
    }
    switch operation {
    case .legacy:
      // 旧设置来自固定位置，调用方无需提供存储键。
      return try NodexSettings.legacy(store)
    case .read:
      let value = try store.read(storageKey(), recoveryDefault: payload["recoveryDefault"])
      return ["value": value ?? NSNull()]
    case .write:
      try store.write(storageKey(), value: payload["value"] ?? NSNull())
      return ["saved": true]
    case .recover:
      let key = try storageKey()
      guard let value = payload["value"], !(value is NSNull) else {
        throw NodexNativeError(code: "INVALID_INPUT", message: "缺少恢复使用的配置")
      }
      return ["backupPath": try store.recover(key, value: value)]
    }
  }

  @MainActor
  private func perform(_ method: String, _ payload: [String: Any]) async throws -> Any {
    let vpn = NodexVPNController.shared
    switch method {
    case "core.snapshot":
      let snapshot = try await vpn.snapshot(payload)
      #if os(macOS) && NODEX_STANDALONE_TUN
      // 前端已启动、内核已响应后再通知应用更新助手回收旧包。
      NodexMacUpdater.acknowledgeLaunch()
      #endif
      return snapshot
    case "core.validate": return try await vpn.validate(payload)
    case "core.start": return try await vpn.start(payload)
    case "core.stop": return try await vpn.stop(controlId: payload["controlTileId"])
    case "core.nodeDiagnosis", "core.diagnosisProgress", "core.previewDelay": return try await vpn.diagnose(method, payload)
    case "core.subscriptionDownload": return try await vpn.downloadSubscription(payload)
    case "resources.prepareRule": return try await vpn.prepareRemoteRule(payload)
    case "resources.ruleStatus", "resources.ruleContents": return try await vpn.requestRemoteRule(method, payload)
    case "core.mode", "core.select", "core.delay", "core.connections", "core.egress", "core.services", "core.connectionPage", "core.closeConnection", "core.rules.get", "core.rules.trace": return try await vpn.request(method, payload)
    case "core.rules.script", "core.rules.scriptSyntax": return try await vpn.evaluateRoutingScript(method, payload)
    case "core.rules.set": return try await vpn.setRoutingRule(payload)
    case "settings.get", "settings.set", "settings.sync": return try await vpn.settings(method, payload)
    case "traffic.get", "traffic.clear", "traffic.retention": return try await vpn.traffic(method, payload)
    case "mitm.get", "mitm.configure", "mitm.certificate", "mitm.set", "mitm.records", "mitm.clear":
      return try await vpn.localMitm(method, payload)
    #if os(iOS)
    case "vpnControl.take":
      return NodexControlRequests.shared.take()
    case "vpnControl.state":
      let id = try NodexJSON.required(payload["id"], label: "控制请求")
      return try await vpn.controlState(id: id, enabled: payload["enabled"] as? Bool == true)
    case "vpnControl.finish":
      let id = try NodexJSON.required(payload["id"], label: "控制请求")
      if let message = await NodexControlRequests.shared.complete(id, error: payload["error"] as? String) { return ["error": message] }
      return [:] as [String: Any]
    case "mobileShortcuts.take":
      return NodexMobileShortcutInbox.take()
    case "mobileShortcuts.widgets":
      if try NodexWidgetData.storePresentation(payload) { NodexControlRefresh.reloadHomeWidget() }
      return [:] as [String: Any]
    case "mitm.export":
      guard payload.isEmpty else { throw NodexNativeError(code: "INVALID_REQUEST", message: "导出证书无需指定参数") }
      guard !exportingMitmCertificate else {
        throw NodexNativeError(code: "EXPORT_BUSY", message: "请先完成当前证书导出")
      }
      exportingMitmCertificate = true
      defer { exportingMitmCertificate = false }
      // 导出只读取已有证书。证书文件名及内容来自当前应用，不接受界面传入的路径或证书。
      guard let status = try await vpn.localMitm("mitm.get", [:]) as? [String: Any],
        status["certificate"] is [String: Any] else {
        throw NodexNativeError(code: "MITM_CERTIFICATE", message: "请先生成 HTTPS 调试证书")
      }
      let certificate = try await vpn.localMitm("mitm.certificate", [:])
      return ["exported": try await NodexMitmExport.share(certificate)]
    #endif
    case "links.poll": return NodexLinkInbox.take()
    case "startup.get", "startup.set": return try await startup(method, payload)
    case "resources.list", "resources.update", "dns.query", "dns.records", "dns.clear": return try await vpn.request(method, payload)
    #if os(macOS) && NODEX_STANDALONE_TUN
    case "core.systemProxy", "core.tun", "core.desktopResume": return try await vpn.request(method, payload)
    case "core.lan":
      throw NodexNativeError(code: "UNSUPPORTED_CAPABILITY", message: "当前 Mac 版本不支持局域网监听开关")
    #else
    case "core.systemProxy", "core.tun", "core.lan":
      throw NodexNativeError(code: "UNSUPPORTED_CAPABILITY", message: "苹果版本使用系统 VPN，此独立开关不适用于当前平台")
    #endif
    case "logs.get", "logs.clear", "records.get": return try await vpn.request(method, payload)
    case "diagnostics.get":
      #if os(macOS) && NODEX_STANDALONE_TUN
      return ["services": [], "platform": ProcessInfo.processInfo.operatingSystemVersionString,
        "packetFlowAvailable": false, "standaloneTun": NodexGoCore().isAvailable()]
      #else
      return ["services": [], "platform": ProcessInfo.processInfo.operatingSystemVersionString,
        "packetFlowAvailable": NodexGoCore().isAvailable()]
      #endif
    #if os(macOS)
    #if !NODEX_STANDALONE_TUN
      case "platform.openNetworkExtensionSettings", "platform.openVpnSettings":
      // 入口固定在本机，不接受网页或 JS 传入任意系统设置链接。
      let pane: String
        if method == "platform.openVpnSettings" { pane = "com.apple.NetworkExtensionSettingsUI.NESettingsUIExtension" }
        else if #available(macOS 15.0, *) { pane = "com.apple.LoginItems-Settings.extension" }
        else { pane = "com.apple.settings.PrivacySecurity.extension" }
      guard let url = URL(string: "x-apple.systempreferences:" + pane), NSWorkspace.shared.open(url) else {
        throw NodexNativeError(code: "SETTINGS_OPEN_FAILED", message: "无法打开系统设置，请从苹果菜单进入系统设置")
      }
      return ["opened": true]
    #endif
    case "window.minimize", "window.maximize", "window.close", "window.drag", "window.state":
      return try handleWindow(method)
    #endif
    case "platform.openUrl":
      return try await openURL(payload)
    case "files.pick": return try await pickFile(script: payload["kind"] as? String == "script")
    case "appearance.background.pick": return try await pickFile(background: true)
    case "configBackup.exportFile", "configBackup.importFile":
      return try await configBackup(method, payload)
    case "configBackup.readBackground":
      return try NodexDocument.readBackground(payload)
    case "configBackup.writeBackground":
      return try NodexDocument.writeBackground(payload)
    case "appearance.background.prune":
      try NodexDocument.pruneBackgrounds(payload["uri"] as? String ?? "")
      return [:] as [String: Any]
    #if os(iOS)
    case "profiles.scanQr":
      guard !scanning else { throw NodexNativeError(code: "SCANNER_BUSY", message: "已有扫码窗口") }
      scanning = true
      defer { scanning = false }
      return try await NodexQRScanner.scan()
    case "updates.check": return try await appStoreUpdate()
    case "updates.download", "updates.install":
      throw NodexNativeError(code: "APP_STORE_UPDATE_REQUIRED", message: "苹果版本通过 App Store 更新，不能直接安装外部更新包")
    #elseif os(macOS) && NODEX_STANDALONE_TUN
    case "updates.check", "updates.progress":
      return try await vpn.request(method, payload)
    case "updates.download":
      // 安装路径只在宿主内部使用，不传给界面，也不接受外部传入的路径。
      guard var info = try await vpn.request(method, payload) as? [String: Any] else {
        throw NodexNativeError(code: "UPDATE_FAILED", message: "未取得更新包信息")
      }
      info.removeValue(forKey: "path")
      return info
    case "updates.install":
      // 安装时重新验证暂存清单和整包，界面不能指定来源、安装路径或命令。
      guard let info = try await vpn.request("updates.prepareInstall", [:]) as? [String: Any],
        info["verified"] as? Bool == true, info["publisherIdentity"] as? String == "nodex-standalone",
        let bundleID = Bundle.main.bundleIdentifier, info["packageId"] as? String == bundleID,
        let digest = info["sha256"] as? String, digest.count == 64,
        let path = info["path"] as? String, path.hasPrefix("/"), path.hasSuffix(".dmg") else {
        throw NodexNativeError(code: "UPDATE_UNVERIFIED", message: "更新包与当前 Mac 客户端不匹配")
      }
      try await NodexMacUpdater.install(image: URL(fileURLWithPath: path), digest: digest, automatic: payload["automatic"] as? Bool == true)
      return ["started": true]
    #endif
    default: throw NodexNativeError(code: "UNKNOWN_OPERATION", message: "当前苹果宿主不支持该操作")
    }
  }

  #if os(macOS)
  @MainActor
  private func handleWindow(_ method: String) throws -> [String: Bool] {
    // 文件选择器、账户子窗口或隐藏主窗口时系统焦点会改变，操作仍应指向 Nodex 主窗口。
    guard let window = NodexWindowPlacement.mainWindow else { throw NodexNativeError(code: "NO_WINDOW", message: "没有可操作的窗口") }
    switch method {
    case "window.minimize": window.miniaturize(nil)
    case "window.maximize": NodexWindowPlacement.toggleMaximized(window)
    case "window.close":
      window.orderOut(nil)
      // 被别的窗口完全遮挡时 orderOut 不一定触发遮挡变化通知。
      NodexMenuState.shared.syncWindowVisibility()
    case "window.state": break
    default:
      // 标题区优先由 RCTView.mouseDownCanMoveWindow 原生拖动；不伪造鼠标事件。
      guard let event = NSApp.currentEvent, event.type == .leftMouseDown, event.window === window else { throw NodexNativeError(code: "NO_DRAG_EVENT", message: "请在标题栏按住鼠标拖动窗口") }
      window.performDrag(with: event)
    }
    return ["maximized": NodexWindowPlacement.isMaximized(window), "minimized": window.isMiniaturized]
  }
  #endif

  /// 两端使用相同的网址校验规则，校验后再交给各自的系统浏览器。
  @MainActor
  private func openURL(_ payload: [String: Any]) async throws -> [String: Bool] {
    let raw = try NodexJSON.required(payload["url"], label: "网址")
    let allowHttp = payload["allowHttp"] as? Bool == true
    guard let url = URL(string: raw), url.user == nil, url.password == nil,
      let host = url.host, !host.isEmpty,
      url.scheme == "https" || (url.scheme == "http" && (allowHttp || ["localhost", "127.0.0.1", "::1"].contains(host))) else {
      throw NodexNativeError(code: "INVALID_URL", message: allowHttp ? "只允许打开 HTTP(S) 网页" : "只允许打开 HTTPS 网页")
    }
    #if os(macOS)
    guard NSWorkspace.shared.open(url) else { throw NodexNativeError(code: "OPEN_URL_FAILED", message: "无法打开系统浏览器") }
    #else
    let opened: Bool = await withCheckedContinuation { continuation in
      UIApplication.shared.open(url, options: [:]) { continuation.resume(returning: $0) }
    }
    guard opened else { throw NodexNativeError(code: "OPEN_URL_FAILED", message: "无法打开系统浏览器") }
    #endif
    return ["opened": true]
  }

  /// 登录启动由系统应用服务管理，授权状态以系统返回值为准。
  @MainActor
  private func startup(_ method: String, _ payload: [String: Any]) async throws -> [String: Any] {
    #if os(macOS)
    if #available(macOS 13.0, *) {
      let service = SMAppService.mainApp
      if method == "startup.set" {
        guard let enabled = payload["enabled"] as? Bool else {
          throw NodexNativeError(code: "INVALID_INPUT", message: "自启动开关必须为布尔值")
        }
        if enabled {
          if service.status != .enabled { try service.register() }
        } else if service.status != .notRegistered {
          try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            service.unregister(completionHandler: { error in
              if let error { continuation.resume(throwing: error) }
              else { continuation.resume(returning: ()) }
            })
          }
        }
      }
      let status = service.status
      return ["supported": true, "enabled": status == .enabled, "requiresApproval": status == .requiresApproval]
    }
    #endif
    // iOS 和不支持 SMAppService 的 macOS 版本不提供登录启动开关。
    if method == "startup.set" {
      throw NodexNativeError(code: "UNSUPPORTED_CAPABILITY", message: "当前系统不支持应用登录自启动")
    }
    return ["supported": false, "enabled": false, "requiresApproval": false]
  }

  @MainActor
  private func pickFile(background: Bool = false, script: Bool = false) async throws -> [String: Any] {
    guard !filePickerOpen else { throw NodexNativeError(code: "PICKER_BUSY", message: "请先完成当前文件选择") }
    filePickerOpen = true
    defer { filePickerOpen = false }
    let types: [UTType] = background
      ? [.jpeg, .png] + [UTType(filenameExtension: "webp")].compactMap { $0 }
      : script ? [UTType(filenameExtension: "js")].compactMap { $0 } + [.plainText]
        : [UTType(filenameExtension: "yaml"), UTType(filenameExtension: "yml")].compactMap { $0 } + [.json, .plainText]
    let url: URL
    #if os(macOS)
    let panel = NSOpenPanel()
    panel.allowedContentTypes = types
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
      panel.begin { continuation.resume(returning: $0) }
    }
    guard response == .OK, let selected = panel.url else {
      if background { return ["cancelled": true] }
      throw NodexNativeError(code: "CANCELLED", message: "已取消文件选择")
    }
    if !background { return try NodexDocument.read(selected) }
    url = selected
    #else
    let result: [String: Any] = try await withCheckedThrowingContinuation { continuation in
      let picker = NodexDocumentPicker(purpose: background ? .background(types) : .subscription(types)) { [weak self] result in
        self?.documentPicker = nil
        continuation.resume(with: result)
      }
      documentPicker = picker
      picker.present()
    }
    if !background || result["cancelled"] as? Bool == true { return result }
    guard let selected = result["url"] as? URL else {
      throw NodexNativeError(code: "NO_FILE", message: "没有选择图片")
    }
    url = selected
    #endif
    // 文件提供者可能需要下载原图，在后台读取并写入应用私有目录，界面仅接收保存后的地址。
    return try await Task.detached(priority: .userInitiated) { try NodexDocument.importBackground(url) }.value
  }

  @MainActor
  private func configBackup(_ method: String, _ payload: [String: Any]) async throws -> [String: Any] {
    guard !filePickerOpen else { throw NodexNativeError(code: "PICKER_BUSY", message: "请先完成当前文件选择") }
    filePickerOpen = true
    defer { filePickerOpen = false }
    let exporting = method == "configBackup.exportFile"
    let type = UTType(filenameExtension: "nodex") ?? .data
    var data: Data?
    if exporting {
      guard let content = payload["content"] as? String, !content.isEmpty, content.utf8.count <= NodexDocument.backupLimit else {
        throw NodexNativeError(code: "BACKUP_SIZE", message: "配置备份必须是大小不超过 16 MiB 的 UTF-8 文本")
      }
      data = Data(content.utf8)
    }
    #if os(macOS)
    let panel: NSSavePanel
    if exporting {
      panel = NSSavePanel()
      panel.nameFieldStringValue = "config.nodex"
      panel.title = "导出 Nodex 配置"
      panel.canCreateDirectories = true
    } else {
      let open = NSOpenPanel()
      open.canChooseDirectories = false
      open.allowsMultipleSelection = false
      open.title = "导入 Nodex 配置"
      panel = open
    }
    panel.allowedContentTypes = [type]
    let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
      panel.begin { continuation.resume(returning: $0) }
    }
    guard response == .OK, let url = panel.url else { return ["cancelled": true] }
    if let data {
      try NodexDocument.saveBackup(data, to: url)
      return ["saved": true]
    }
    return try NodexDocument.readBackup(url)
    #else
    var temporary: URL?
    defer { if let temporary { try? FileManager.default.removeItem(at: temporary) } }
    let purpose: NodexDocumentPicker.Purpose
    if let data {
      // 系统选择器负责将副本保存到用户地点；选择完成或取消后均删除私有临时副本。
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
      temporary = directory
      let file = directory.appendingPathComponent("config.nodex")
      try data.write(to: file, options: .atomic)
      purpose = .backupExport(file)
    } else { purpose = .backupImport([type, .data]) }
    return try await withCheckedThrowingContinuation { continuation in
      let picker = NodexDocumentPicker(purpose: purpose) { [weak self] result in
        self?.documentPicker = nil
        continuation.resume(with: result)
      }
      documentPicker = picker
      picker.present()
    }
    #endif
  }

  @MainActor
  private func appStoreUpdate() async throws -> [String: Any] {
    guard let identifier = Bundle.main.bundleIdentifier else { throw NodexNativeError(code: "BUNDLE_NOT_CONFIGURED", message: "应用标识尚未配置") }
    var components = URLComponents(string: "https://itunes.apple.com/lookup")!
    components.queryItems = [URLQueryItem(name: "bundleId", value: identifier), URLQueryItem(name: "country", value: "us")]
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 20
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let (data, response) = try await session.data(from: components.url!)
    guard (response as? HTTPURLResponse)?.statusCode == 200, data.count < 2 * 1024 * 1024,
      let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let entries = root["results"] as? [[String: Any]], let app = entries.first,
      let remoteBundle = app["bundleId"] as? String, remoteBundle.caseInsensitiveCompare(identifier) == .orderedSame,
      let version = app["version"] as? String, let link = app["trackViewUrl"] as? String,
      let url = URL(string: link), url.scheme == "https", url.host == "apps.apple.com" else {
      throw NodexNativeError(code: "APP_NOT_PUBLISHED", message: "未查询到该应用的美国区 App Store 版本；发布前请完成苹果上架配置")
    }
    let current = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    let display = Bundle.main.object(forInfoDictionaryKey: "NodexDisplayVersion") as? String ?? current
    let newer = version.compare(current, options: .numeric) == .orderedDescending
    // 商店版本采用三段数字，界面按发布日期和时分秒补齐显示位数。
    let parts = version.split(separator: ".").compactMap { Int($0) }
    let remoteDisplay: String
    if parts.count == 3, (2020...9999).contains(parts[0]), (101...1231).contains(parts[1]), (0...235959).contains(parts[2]) {
      remoteDisplay = String(format: "v%04d.%04d.%06d", parts[0], parts[1], parts[2])
    } else {
      remoteDisplay = version
    }
    return ["available": newer, "verified": true, "channel": "appStore", "currentVersion": display,
      "version": remoteDisplay, "storeUrl": link, "notes": app["releaseNotes"] as? String ?? ""]
  }
}

/// URL 仅留在内存一次性队列，不写日志/明文文件；共享业务层再次校验 install-config 与目标网址。
enum NodexLinkInbox {
  private static let lock = NSLock()
  private static var links: [String] = []

  @discardableResult
  static func put(_ url: URL) -> Bool {
    let raw = url.absoluteString
    guard let scheme = url.scheme?.lowercased(), ["nodex", "clash"].contains(scheme), raw.count <= 16384,
      !raw.unicodeScalars.contains(where: { $0.value < 32 }) else { return false }
    lock.lock(); defer { lock.unlock() }
    if links.contains(raw) { return true }
    guard links.count < 8 else { return false }
    links.append(raw)
    return true
  }

  static func take() -> [String] {
    lock.lock(); defer { lock.unlock() }
    let result = links
    links.removeAll()
    return result
  }
}

enum NodexDocument {
  static let backupLimit = 16 * 1024 * 1024
  private static let imageLimit = 10 * 1024 * 1024
  private static let managedName = #"^bg-[0-9a-f-]{36}\.(?:png|jpg|webp)$"#

  static func read(_ url: URL) throws -> [String: String] {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    let data = try Data(contentsOf: url, options: [.mappedIfSafe])
    guard data.count <= 10 * 1024 * 1024, let content = String(data: data, encoding: .utf8) else {
      throw NodexNativeError(code: "INVALID_FILE", message: "请选择不超过 10 MB 的 UTF-8 配置文件")
    }
    return ["name": url.deletingPathExtension().lastPathComponent, "content": content]
  }

  static func readBackup(_ url: URL) throws -> [String: Any] {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    var coordinationError: NSError?
    var readResult: Result<Data, Error>?
    NSFileCoordinator().coordinate(readingItemAt: url, options: .withoutChanges, error: &coordinationError) { chosen in
      readResult = Result { try readFile(chosen, limit: backupLimit) }
    }
    do {
      guard coordinationError == nil, let readResult else {
        throw NodexNativeError(code: "BACKUP_FILE_ERROR", message: "无法读取选中的配置备份")
      }
      let data = try readResult.get()
      guard let content = String(data: data, encoding: .utf8) else {
        throw NodexNativeError(code: "BACKUP_ENCODING", message: "配置备份必须使用 UTF-8 编码")
      }
      return ["content": content]
    } catch let error as NodexNativeError { throw error }
    catch { throw NodexNativeError(code: "BACKUP_FILE_ERROR", message: "无法读取选中的配置备份") }
  }

  static func saveBackup(_ content: Data, to url: URL) throws {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    var coordinationError: NSError?
    var result: Result<Void, Error>?
    NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &coordinationError) { chosen in
      result = Result { try content.write(to: chosen, options: .atomic) }
    }
    guard coordinationError == nil, let result, case .success = result else {
      throw NodexNativeError(code: "BACKUP_FILE_ERROR", message: "无法保存配置备份，请检查文件夹权限")
    }
  }

  private static func readFile(_ url: URL, limit: Int) throws -> Data {
    let attributes = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
    guard attributes.isRegularFile == true, attributes.isSymbolicLink != true,
      let size = attributes.fileSize, size > 0, size <= limit else {
      throw NodexNativeError(code: "BACKUP_SIZE", message: "文件类型无效或超过备份大小限制")
    }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let data = try NodexSettings.readBounded(handle, maxBytes: limit)
    guard data.count == size else {
      throw NodexNativeError(code: "BACKUP_SIZE", message: "文件在读取期间发生变化或超过备份大小限制")
    }
    return data
  }

  private static func imageDirectory() throws -> URL {
    let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let directory = base.resolvingSymlinksInPath().appendingPathComponent("NodexAppearance", isDirectory: true)
    guard directory.resolvingSymlinksInPath().path == directory.path else {
      throw NodexNativeError(code: "BACKGROUND_URI_INVALID", message: "背景图片目录无效")
    }
    return directory
  }

  private static func ownedImage(_ raw: String, in directory: URL) throws -> URL {
    guard let url = URL(string: raw), url.isFileURL, url.host == nil || url.host == "",
      url.deletingLastPathComponent().resolvingSymlinksInPath().path == directory.path,
      url.lastPathComponent.range(of: managedName, options: .regularExpression) != nil else {
      throw NodexNativeError(code: "BACKGROUND_URI_INVALID", message: "仅允许访问 Nodex 管理的背景图片")
    }
    return directory.appendingPathComponent(url.lastPathComponent)
  }

  static func readBackground(_ payload: [String: Any]) throws -> [String: String] {
    let file = try ownedImage(payload["uri"] as? String ?? "", in: imageDirectory())
    let data = try readFile(file, limit: imageLimit)
    return ["base64": data.base64EncodedString(), "extension": file.pathExtension]
  }

  static func importBackground(_ url: URL) throws -> [String: String] {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    var coordinationError: NSError?
    var readResult: Result<Data, Error>?
    NSFileCoordinator().coordinate(readingItemAt: url, options: .withoutChanges, error: &coordinationError) { chosen in
      readResult = Result { try readFile(chosen, limit: imageLimit) }
    }
    guard coordinationError == nil, let readResult, case let .success(data) = readResult,
      let ext = backgroundExtension(data) else {
      throw NodexNativeError(code: "BACKGROUND_INVALID", message: "请选择可读取且大小不超过 10 MiB 的 JPEG、PNG 或 WebP 图片")
    }
    return try saveBackground(data, ext: ext, name: url.lastPathComponent)
  }

  static func writeBackground(_ payload: [String: Any]) throws -> [String: String] {
    guard let base64 = payload["base64"] as? String, base64.utf8.count <= 4 * ((imageLimit + 2) / 3),
      let data = Data(base64Encoded: base64), !data.isEmpty, data.count <= imageLimit,
      let ext = payload["extension"] as? String, backgroundExtension(data) == ext else {
      throw NodexNativeError(code: "BACKGROUND_INVALID", message: "配置备份中的背景图片无效或超过大小限制")
    }
    return try saveBackground(data, ext: ext, name: payload["name"] as? String ?? "背景图片")
  }

  private static func backgroundExtension(_ data: Data) -> String? {
    guard let image = CGImageSourceCreateWithData(data as CFData, nil),
      let identifier = CGImageSourceGetType(image),
      let metadata = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [String: Any],
      let width = metadata[kCGImagePropertyPixelWidth as String] as? Int, width > 0, width <= 40000000,
      let height = metadata[kCGImagePropertyPixelHeight as String] as? Int, height > 0, height <= 40000000 / width else {
      return nil
    }
    return ["public.png": "png", "public.jpeg": "jpg", "org.webmproject.webp": "webp"][identifier as String]
  }

  private static func saveBackground(_ data: Data, ext: String, name: String) throws -> [String: String] {
    let directory = try imageDirectory()
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let file = directory.appendingPathComponent("bg-\(UUID().uuidString.lowercased()).\(ext)")
    try data.write(to: file, options: .atomic)
    return ["uri": file.absoluteString, "name": String(name.prefix(200))]
  }

  static func pruneBackgrounds(_ raw: String) throws {
    let directory = try imageDirectory()
    guard FileManager.default.fileExists(atPath: directory.path) else { return }
    let keep: URL? = raw.isEmpty ? nil : try ownedImage(raw, in: directory)
    for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      where file != keep && file.lastPathComponent.range(of: managedName, options: .regularExpression) != nil {
      try? FileManager.default.removeItem(at: file)
    }
  }
}

#if os(iOS)
private final class NodexDocumentPicker: NSObject, UIDocumentPickerDelegate {
  enum Purpose { case subscription([UTType]), background([UTType]), backupImport([UTType]), backupExport(URL) }
  private let purpose: Purpose
  private let completion: (Result<[String: Any], Error>) -> Void
  private var completed = false
  init(purpose: Purpose, completion: @escaping (Result<[String: Any], Error>) -> Void) {
    self.purpose = purpose; self.completion = completion
  }
  @MainActor func present() {
    guard let controller = AppDelegate.activePresenter() else {
      finish(.failure(NodexNativeError(code: "NO_WINDOW", message: "没有可用窗口来选择文件"))); return
    }
    let picker: UIDocumentPickerViewController
    switch purpose {
    case .subscription(let types):
      picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
    case .background(let types), .backupImport(let types):
      picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
    case .backupExport(let url):
      picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
    }
    picker.delegate = self
    picker.allowsMultipleSelection = false
    controller.present(picker, animated: true)
  }
  private func finish(_ result: Result<[String: Any], Error>) {
    guard !completed else { return }; completed = true; completion(result)
  }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    if case .subscription = purpose { finish(.failure(NodexNativeError(code: "CANCELLED", message: "已取消文件选择"))) }
    else { finish(.success(["cancelled": true])) }
  }
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let url = urls.first else { finish(.failure(NodexNativeError(code: "NO_FILE", message: "没有选择文件"))); return }
    do {
      switch purpose {
      case .subscription: finish(.success(try NodexDocument.read(url)))
      case .background: finish(.success(["url": url]))
      case .backupImport: finish(.success(try NodexDocument.readBackup(url)))
      case .backupExport: finish(.success(["saved": true]))
      }
    } catch { finish(.failure(error)) }
  }
}
#endif
