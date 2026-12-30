import Foundation
import Network
import NetworkExtension
import Darwin

/// 只使用公开 packetFlow API，将 IP 包交给 Go/gVisor 栈；不通过 KVC 获取私有 utun fd。
final class PacketTunnelProvider: NEPacketTunnelProvider {
  private let runtime = NodexRuntime()
  private var dnsPathMonitor: NWPathMonitor?
  #if os(iOS)
  private let store = NodexSecureStore()
  #endif
  private let lifecycle = NSLock()
  private let control = DispatchQueue(label: "nodex.packet.control")
  private let requests = DispatchQueue(label: "nodex.packet.requests", attributes: .concurrent)
  private var active = false
  #if os(iOS)
  private var statusSocket: Int32 = -1
  private var widgetTimer: DispatchSourceTimer?
  private var widgetSampleObserver: Int32?
  private var lastWidgetTraffic: NodexWidgetTraffic?
  // 手选节点随订阅隔离。热切换时更换这个标识，系统隧道仍使用原恢复标识。
  private var selectionRecoveryId: String?
  #endif
  // 恢复标识属于当前扩展生命周期。用户断开时只封禁这一轮，避免影响之后的手动连接。
  private var recoveryId: String?
  private var lifecycleVersion: UInt64 = 0
  private var packetWriteFailures: UInt64 = 0
  private var lastWriteFailed = false

  private func isActive(_ version: UInt64) -> Bool {
    lifecycle.lock(); defer { lifecycle.unlock() }
    return active && lifecycleVersion == version
  }
  private func setActive(_ value: Bool) { lifecycle.lock(); active = value; lifecycle.unlock() }
  private func nextLifecycle(recoveryId: String? = nil) -> (version: UInt64, previousRecoveryId: String?) {
    lifecycle.lock(); defer { lifecycle.unlock() }
    #if os(iOS)
    if statusSocket >= 0 { close(statusSocket); statusSocket = -1 }
    #endif
    let previousRecoveryId = self.recoveryId
    self.recoveryId = recoveryId
    lifecycleVersion += 1; active = false
    return (lifecycleVersion, previousRecoveryId)
  }

  private func publishReady(_ version: UInt64) -> Bool {
    lifecycle.lock(); defer { lifecycle.unlock() }
    guard lifecycleVersion == version else { return false }
    #if os(iOS)
    if let path = try? NodexControlPresence.address() {
      statusSocket = NodexPublishTunnel(path)
      if statusSocket < 0 { NSLog("Nodex 系统组件状态发布失败（%d）", errno) }
    }
    #endif
    active = true
    return true
  }
  private func isCurrent(_ version: UInt64) -> Bool { lifecycle.lock(); defer { lifecycle.unlock() }; return lifecycleVersion == version }
  private func recordWrite(_ accepted: Bool, count: Int) {
    lifecycle.lock(); defer { lifecycle.unlock() }
    lastWriteFailed = !accepted
    if !accepted { packetWriteFailures += min(UInt64(count), UInt64.max - packetWriteFailures) }
  }

  #if os(macOS)
  private func systemTunnelScope() throws -> String {
    let configuration = (protocolConfiguration as? NETunnelProviderProtocol)?.providerConfiguration
    return try NodexMacTunnelHandoff.identifier(configuration?[NodexMacTunnelHandoff.scopeKey])
  }

  private func isSystemTunnelActive() -> Bool {
    lifecycle.lock(); defer { lifecycle.unlock() }
    return active
  }

  private func stageSystemTunnel(_ payload: [String: Any], completion: ((Data?) -> Void)?) {
    control.async {
      do {
        let scope = try self.systemTunnelScope()
        let result = try NodexMacTunnelHandoff.stage(scope, payload: payload)
        if result.firstChunk {
          self.control.asyncAfter(deadline: .now() + NodexMacTunnelHandoff.lifetime) {
            NodexMacTunnelHandoff.expire(scope, ticket: result.ticket)
          }
        }
        completion?(Data(NodexJSON.success(["received": result.received]).utf8))
      } catch { completion?(Data(NodexJSON.failure(error).utf8)) }
    }
  }
  #endif

  override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
    #if os(iOS)
    let configuration = (protocolConfiguration as? NETunnelProviderProtocol)?.providerConfiguration
    let configuredKey = configuration?["candidateKey"] as? String
    let requestedKey = options?["candidateKey"] as? String
    let recoveryId = configuration?["recoveryId"] as? String
    let requestedId = options?["recoveryId"] as? String
    #else
    let recoveryId: String? = nil
    #endif
    let version = nextLifecycle(recoveryId: recoveryId).version
    control.async {
      #if os(macOS)
      var cleanRuntime = false
      #else
      let cleanRuntime = true
      #endif
      do {
        guard self.isCurrent(version) else { completionHandler(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)); return }
        #if os(iOS)
        self.stopWidgetSampling()
        if let recoveryId {
          if configuredKey == nil || ((requestedKey != nil || requestedId != nil) && (requestedId != recoveryId || requestedKey != configuredKey)) {
            // 候选文件槽位会复用，过期的手动请求不能借用新连接的恢复标识。
            completionHandler(NodexNativeError(code: "STALE_OPERATION", message: "VPN 启动请求已变化，请打开 Nodex 重新连接"))
            return
          }
          if let blocked = try self.store.read(NodexAppleConfiguration.recoveryBlockedKey) as? [String: Any],
            blocked["id"] as? String == recoveryId {
            // 系统可能已经排队执行按需启动；显式断开之后仍应显示断开。
            completionHandler(NodexNativeError(code: "VPN_RECOVERY_BLOCKED", message: "VPN 已手动断开，请打开 Nodex 重新连接"))
            return
          }
        }
        let key = requestedKey ?? configuredKey ?? "nodex.tunnel.config.v1"
        guard let savedPayload = try self.store.read(key) as? [String: Any] else {
          throw NodexNativeError(code: "CONFIG_NOT_FOUND", message: "没有找到加密的已验证候选配置")
        }
        var payload = savedPayload
        // 手动启动与系统按需重连都读取最新的模式，避免复用旧候选中的值。
        payload["mode"] = NodexRuntime.savedTunnelMode()
        // 扩展冷启动时没有运行版本可供比对，允许加载已保存的候选配置。
        payload.removeValue(forKey: "refreshRevision")
        let storedRecoveryId = payload.removeValue(forKey: "recoveryId") as? String
        guard storedRecoveryId == recoveryId else {
          completionHandler(NodexNativeError(code: "STALE_OPERATION", message: "VPN 恢复配置已更换，请打开 Nodex 重新连接"))
          return
        }
        let embeddedSettings = payload.removeValue(forKey: "launchSettings") as? [String: Any]
        self.selectionRecoveryId = payload.removeValue(forKey: "selectionRecoveryId") as? String ?? recoveryId
        try self.runtime.initialize(role: "tunnel")
        // 系统恢复扩展时使用上次确认连接的偏好，待应用设置不参与恢复。
        if let settings = try embeddedSettings ?? (self.store.read(NodexAppleConfiguration.launchSettingsKey) as? [String: Any]) {
          if settings["settings"] is [String: Any] { _ = try self.runtime.invoke("settings.sync", payload: settings) }
          else { _ = try self.runtime.invoke("settings.set", payload: ["patch": settings]) }
        }
        #else
        let scope = try self.systemTunnelScope()
        let launch = try NodexMacTunnelHandoff.take(scope, options: options)
        var payload = launch.payload
        payload.removeValue(forKey: "refreshRevision")
        try self.runtime.initializeMacTunnel(scope: scope)
        cleanRuntime = true
        _ = try self.runtime.invoke("settings.sync", payload: launch.settings)
        #endif
        _ = try self.runtime.invoke("core.validate", payload: payload)
        guard self.isCurrent(version) else { completionHandler(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)); return }
        _ = try self.runtime.invoke("core.start", payload: payload)
        #if os(iOS)
        if let selectionId = self.selectionRecoveryId { self.restoreSelections(selectionId) }
        #endif
        try self.runtime.startPackets { [weak self] packets, protocols in
          guard let self = self else { return false }
          // 路由尚未就绪或停止期间不向系统写入包，但不把这个过渡状态当成 Go 栈故障。
          guard self.isActive(version) else { return true }
          let accepted = self.packetFlow.writePackets(packets, withProtocols: protocols)
          self.recordWrite(accepted, count: packets.count)
          // 单次系统写入失败丢弃当前包，无积压重试队列，继续处理后续数据包。
          return true
        }
        let settings = try self.networkSettings()
        self.setTunnelNetworkSettings(settings) { error in
          self.control.async {
            guard self.isCurrent(version) else { completionHandler(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)); return }
            if let error = error { self.failStart(error, version: version, completion: completionHandler); return }
            guard self.publishReady(version) else { completionHandler(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)); return }
            self.readNextBatch(version)
            self.watchDNSPath(version)
            #if os(iOS)
            // 系统重新拉起并连通后，清掉同一配置上次恢复失败的提示。
            try? self.store.remove("nodex.tunnel.last-error")
            #endif
            completionHandler(nil)
            #if os(iOS)
            self.startWidgetSampling(version)
            NodexControlRefresh.reload()
            #endif
          }
        }
      } catch { self.failStart(error, version: version, cleanRuntime: cleanRuntime, completion: completionHandler) }
    }
  }

  /// 两端都在设置隧道前读取初始 DNS。切换 Wi-Fi、蜂窝或有线网络后只刷新解析器。
  private func watchDNSPath(_ version: UInt64) {
    dnsPathMonitor?.cancel()
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] _ in
      guard let self = self, self.isActive(version) else { return }
      _ = try? self.runtime.invoke("dns.networkChanged")
    }
    dnsPathMonitor = monitor
    monitor.start(queue: control)
  }

  /// iOS 和 macOS 的系统 VPN 使用默认路由接收公网流量，局域网排除段由当前内核配置提供。
  private func networkSettings() throws -> NEPacketTunnelNetworkSettings {
    struct Route: Decodable {
      let address: String
      let prefixLength: Int
      let subnetMask: String?
    }
    struct Plan: Decodable { let routes: [Route] }
    let value = try runtime.invoke("core.tunRoutes")
    let data = try JSONSerialization.data(withJSONObject: value)
    let plan = try JSONDecoder().decode(Plan.self, from: data)
    var excluded4: [NEIPv4Route] = []
    var excluded6: [NEIPv6Route] = []
    for route in plan.routes {
      if let mask = route.subnetMask {
        excluded4.append(NEIPv4Route(destinationAddress: route.address, subnetMask: mask))
      } else {
        excluded6.append(NEIPv6Route(destinationAddress: route.address, networkPrefixLength: NSNumber(value: route.prefixLength)))
      }
    }
    let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "198.18.0.1")
    let ipv4 = NEIPv4Settings(addresses: ["198.18.0.1"], subnetMasks: ["255.255.255.252"])
    ipv4.includedRoutes = [NEIPv4Route.default()]
    ipv4.excludedRoutes = excluded4
    settings.ipv4Settings = ipv4
    let ipv6 = NEIPv6Settings(addresses: ["fdfe:dcba:9876::1"], networkPrefixLengths: [126])
    ipv6.includedRoutes = [NEIPv6Route.default()]
    ipv6.excludedRoutes = excluded6
    settings.ipv6Settings = ipv6
    let dns = NEDNSSettings(servers: ["198.18.0.2"])
    dns.matchDomains = [""]
    settings.dnsSettings = dns
    settings.mtu = 1500
    return settings
  }

  private func failStart(_ error: Error, version: UInt64, cleanRuntime: Bool = true, completion: @escaping (Error?) -> Void) {
    guard isCurrent(version) else { completion(NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)); return }
    setActive(false)
    if cleanRuntime { runtime.stopTunnelCore() }
    let known = error as? NodexNativeError
    #if os(iOS)
    stopWidgetSampling()
    try? store.write("nodex.tunnel.last-error", value: ["message": known?.message ?? "系统隧道启动失败，请检查签名和网络权限"])
    completion(error)
    NodexControlRefresh.reload()
    #else
    // macOS 宿主通过系统 API 取上次断开原因，扩展不写入另一个用户的钥匙串或容器。
    let message = known?.message ?? "系统隧道启动失败，请检查签名和网络权限"
    completion(NSError(domain: "app.nodex.PacketTunnel", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
    #endif
  }

  private func readNextBatch(_ version: UInt64) {
    guard isActive(version) else { return }
    packetFlow.readPackets { [weak self] packets, _ in
      guard let self = self else { return }
      self.runtime.push(packets) { self.isActive(version) }
      self.readNextBatch(version)
    }
  }

  override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
    let closing = nextLifecycle()
    control.async {
      self.dnsPathMonitor?.cancel()
      self.dnsPathMonitor = nil
      #if os(iOS)
      self.stopWidgetSampling()
      if reason == .userInitiated, let recoveryId = closing.previousRecoveryId {
        do { try self.store.write(NodexAppleConfiguration.recoveryBlockedKey, value: ["id": recoveryId]) }
        catch { NSLog("Nodex 无法保存 VPN 手动断开状态") }
        try? self.store.remove("nodex.tunnel.last-error")
      }
      #endif
      self.setActive(false)
      self.runtime.stopTunnelCore()
      completionHandler()
      #if os(iOS)
      NodexControlRefresh.reload()
      #endif
    }
  }

  #if os(iOS)
  private static let selectionsKey = "nodex.tunnel.selections.v1"

  /// 只在系统隧道实际运行时采样。用当前转发内核的轻量读数，组件不会唤醒宿主或触发测速。
  private func startWidgetSampling(_ version: UInt64) {
    refreshWidgetTraffic(version)
    var token: Int32 = 0
    if notify_register_dispatch(NodexWidgetData.sampleNotification, &token, control, { [weak self] _ in
      self?.refreshWidgetTraffic(version, requested: true)
    }) == NOTIFY_STATUS_OK { widgetSampleObserver = token }
    let timer = DispatchSource.makeTimerSource(queue: control)
    timer.schedule(deadline: .now() + .seconds(15), repeating: .seconds(15), leeway: .seconds(3))
    timer.setEventHandler { [weak self] in self?.refreshWidgetTraffic(version) }
    widgetTimer = timer
    timer.resume()
  }

  private func stopWidgetSampling() {
    if let token = widgetSampleObserver { notify_cancel(token); widgetSampleObserver = nil }
    widgetTimer?.cancel()
    widgetTimer = nil
    lastWidgetTraffic = nil
    NodexWidgetData.clearTraffic()
  }

  private func refreshWidgetTraffic(_ version: UInt64, requested: Bool = false) {
    guard isActive(version) else { return }
    let presentation = NodexWidgetData.presentation()
    let payload = presentation?.group.map { ["group": $0 as Any] } ?? [:]
    guard let result = try? runtime.invoke("core.widgetSnapshot", payload: payload) as? [String: Any],
      result["running"] as? Bool == true, isActive(version) else { return }
    let sample = NodexWidgetTraffic(result, presentation: presentation)
    let routeChanged = lastWidgetTraffic.map { !$0.hasSameRoute(as: sample) } ?? false
    if !requested, let lastWidgetTraffic, !routeChanged, lastWidgetTraffic.hasSameRates(as: sample),
      sample.sampledAt.timeIntervalSince(lastWidgetTraffic.sampledAt) < 45 { return }
    do {
      try NodexWidgetData.storeTraffic(sample)
      lastWidgetTraffic = sample
      if routeChanged || requested { NodexControlRefresh.reloadHomeWidget() }
    } catch { NSLog("Nodex 无法保存桌面组件状态") }
  }

  private func readSelections(_ recoveryId: String) throws -> [String: String] {
    guard let saved = try store.read(Self.selectionsKey) as? [String: Any], saved["id"] as? String == recoveryId else { return [:] }
    return saved["selections"] as? [String: String] ?? [:]
  }

  private func restoreSelections(_ recoveryId: String) {
    do {
      let saved = try readSelections(recoveryId)
      // 只回放用户手选过的节点。远程节点已移除时，继续使用配置中该分组的默认选择。
      var unavailable = false
      for (group, name) in saved {
        do { _ = try runtime.invoke("core.select", payload: ["group": group, "name": name]) }
        catch { unavailable = true }
      }
      if unavailable { NSLog("Nodex 部分已保存的 VPN 节点无法恢复，已沿用当前配置的默认选择") }
    } catch { NSLog("Nodex 无法读取 VPN 恢复策略组") }
  }

  private func select(_ method: String, payload: [String: Any], session: (version: UInt64, recoveryId: String?), completion: ((Data?) -> Void)?) {
    // 同一恢复记录的选择与生命周期在同一队列处理，避免并发写回互相覆盖。
    control.async {
      do {
        guard self.isActive(session.version) else {
          throw NodexNativeError(code: "STALE_OPERATION", message: "隧道状态正在改变，请重新选择节点")
        }
        let result = try self.runtime.invoke(method, payload: payload)
        // 选择回执可能是单组或完整快照。只记录内核已确认的手选值，不能把故障转移的
        // 当前出口或刚被拒绝的目标写进系统自动重连使用的配置。
        let reply = result as? [String: Any]
        let requestedGroup = method == "core.mode" ? "GLOBAL" : (payload["group"] as? String)
        let requestedName = method == "core.mode" ? (payload["group"] as? String) : (payload["name"] as? String)
        let observed = (reply?["group"] as? String) == requestedGroup
          ? reply : (reply?["groups"] as? [[String: Any]])?.first { ($0["name"] as? String) == requestedGroup }
        if let recoveryId = self.selectionRecoveryId, let group = requestedGroup, let name = requestedName,
          let observed, ((observed["fixed"] as? String) ?? (observed["now"] as? String)) == name {
          do {
            var saved = try self.readSelections(recoveryId)
            if saved[group] != name {
              saved[group] = name
              try self.store.write(Self.selectionsKey, value: ["id": recoveryId, "selections": saved])
            }
          } catch { NSLog("Nodex 无法保存 VPN 恢复策略组") }
        }
        self.refreshWidgetTraffic(session.version)
        completion?(Data(NodexJSON.success(result).utf8))
      } catch { completion?(Data(NodexJSON.failure(error).utf8)) }
    }
  }
  #endif

  private func currentSelectionSession() -> (version: UInt64, recoveryId: String?) {
    lifecycle.lock()
    defer { lifecycle.unlock() }
    return (lifecycleVersion, recoveryId)
  }

  private func reloadProfile(_ request: [String: Any], session: (version: UInt64, recoveryId: String?), completion: ((Data?) -> Void)?) {
    // 热重载与系统启停和节点持久化共用串行队列，PacketFlow 保持运行。
    control.async {
      do {
        guard self.isActive(session.version) else {
          throw NodexNativeError(code: "PROFILE_CHANGED", message: "系统隧道已变化，未切换订阅")
        }
        #if os(iOS)
        let config = (self.protocolConfiguration as? NETunnelProviderProtocol)?.providerConfiguration
        guard let recoveryId = session.recoveryId, let key = config?["candidateKey"] as? String,
          let previous = try self.store.read(key) as? [String: Any], previous["recoveryId"] as? String == recoveryId else {
          throw NodexNativeError(code: "HOT_RELOAD_UNAVAILABLE", message: "旧系统隧道需要重新连接")
        }
        guard let id = request["id"] as? String, let staged = try self.store.read(NodexTunnelProfileReload.stagedKey) as? [String: Any],
          staged["id"] as? String == id, var payload = staged["payload"] as? [String: Any],
          let revision = payload["revision"] as? String, !revision.isEmpty,
          let expected = payload["refreshRevision"] as? String, !expected.isEmpty, previous["revision"] as? String == expected else {
          throw NodexNativeError(code: "PROFILE_CHANGED", message: "已保存的隧道配置发生变化，未切换订阅")
        }
        var recovered = payload
        recovered.removeValue(forKey: "refreshRevision")
        recovered["recoveryId"] = recoveryId
        recovered["selectionRecoveryId"] = id
        if let settings = try NodexSettings.desired(self.store) { recovered["launchSettings"] = settings }
        else { recovered["launchSettings"] = previous["launchSettings"] }
        #else
        let scope = try self.systemTunnelScope()
        guard let ticket = request[NodexMacTunnelHandoff.ticketKey] as? String,
          let encoded = request[NodexMacTunnelHandoff.secretKey] as? String, let secret = Data(base64Encoded: encoded) else {
          throw NodexNativeError(code: "VPN_HANDOFF_INVALID", message: "系统扩展未取得订阅配置交接标识")
        }
        let options: [String: NSObject] = [NodexMacTunnelHandoff.ticketKey: ticket as NSString, NodexMacTunnelHandoff.secretKey: secret as NSData]
        var payload = try NodexMacTunnelHandoff.take(scope, options: options).payload
        #endif
        guard payload["switchProfile"] as? Bool == true, let expectedRevision = payload["refreshRevision"] as? String, !expectedRevision.isEmpty else {
          throw NodexNativeError(code: "INVALID_PAYLOAD", message: "缺少当前订阅版本，无法热切换")
        }
        payload["hotReloadOnly"] = true
        _ = try self.runtime.invoke("core.start", payload: payload)
        guard self.isActive(session.version) else {
          throw NodexNativeError(code: "PROFILE_CHANGED", message: "系统隧道已变化，未保存切换结果")
        }
        #if os(iOS)
        do { try self.store.write(key, value: recovered) }
        catch {
          // 系统恢复记录没有提交。用上次保存的订阅及手选节点恢复正在运行的配置。
          var restore = previous
          restore["refreshRevision"] = revision
          restore["switchProfile"] = true
          restore["hotReloadOnly"] = true
          if let selectionId = self.selectionRecoveryId, let saved = try? self.readSelections(selectionId) {
            restore["selections"] = (previous["selections"] as? [String: String] ?? [:]).merging(saved) { _, current in current }
          }
          do { _ = try self.runtime.invoke("core.start", payload: restore) }
          catch { throw NodexNativeError(code: "RESTORE_FAILED", message: "未能保存订阅恢复记录，原订阅也未能恢复，请核对当前连接") }
          throw NodexNativeError(code: "STORAGE_WRITE", message: "未能保存订阅恢复记录，已恢复原订阅")
        }
        self.selectionRecoveryId = id
        #endif
        completion?(Data(NodexJSON.success(["applied": true]).utf8))
        #if os(iOS)
        self.refreshWidgetTraffic(session.version)
        #endif
      } catch { completion?(Data(NodexJSON.failure(error).utf8)) }
    }
  }

  override func handleAppMessage(_ messageData: Data, completionHandler: ((Data?) -> Void)?) {
    // 测速可能等待远端，不能堵住快照、模式切换或系统停止；Go 内部另有并发上限与锁。
    let session = currentSelectionSession()
    requests.async {
      do {
        let request = try NodexJSON.dictionary(String(decoding: messageData, as: UTF8.self))
        let method = try NodexJSON.required(request["method"], label: "操作名称")
        let payload = request["payload"] as? [String: Any] ?? [:]
        if method == NodexTunnelProfileReload.method {
          self.reloadProfile(payload, session: session, completion: completionHandler)
          return
        }
        #if os(macOS)
        if method == NodexMacTunnelHandoff.stageMethod {
          self.stageSystemTunnel(payload, completion: completionHandler)
          return
        }
        if method == NodexMacTunnelHandoff.modeMethod {
          try self.runtime.initializeMacTunnel(scope: self.systemTunnelScope())
          let snapshot = try self.runtime.invoke("core.snapshot") as? [String: Any]
          completionHandler?(Data(NodexJSON.success(["mode": snapshot?["mode"] as? String ?? "rule"]).utf8))
          return
        }
        #endif
        // 生命周期只由系统启动/停止入口负责，JS 不能通过查询 RPC 绕过系统 VPN 管理器。
        let allowed = ["core.snapshot", "core.mode", "core.select", "core.delay", "core.connections", "core.nodeDiagnosis", "core.diagnosisProgress", "core.subscriptionDownload", "core.egress", "core.services", "logs.get", "logs.clear", "records.get", "diagnostics.get",
          "core.connectionPage", "core.closeConnection", "core.rules.get", "core.rules.set", "core.rules.trace", "settings.get", "settings.set", "settings.sync", "resources.list", "resources.update", "resources.prepareRule", "resources.ruleStatus", "resources.ruleContents", "dns.query", "dns.records", "dns.clear",
          "traffic.get", "traffic.clear", "traffic.retention"]
        guard allowed.contains(method) else { throw NodexNativeError(code: "UNSUPPORTED_OPERATION", message: "该扩展操作不受支持") }
        if method == "resources.update", !self.isActive(session.version) {
          throw NodexNativeError(code: "STALE_OPERATION", message: "隧道状态已改变，未开始资源更新")
        }
        #if os(iOS)
        if method == "core.subscriptionDownload", NodexSubscriptionHTTP.handles(payload) {
          Task {
            do { completionHandler?(Data(NodexJSON.success(try await NodexSubscriptionHTTP.download(payload)).utf8)) }
            catch { completionHandler?(Data(NodexJSON.failure(error).utf8)) }
          }
          return
        }
        if method == "core.select" || method == "core.mode" {
          self.select(method, payload: payload, session: session, completion: completionHandler)
          return
        }
        #else
        guard self.isSystemTunnelActive() || ["traffic.get", "traffic.clear", "traffic.retention", "resources.prepareRule", "resources.ruleStatus", "resources.ruleContents"].contains(method) else {
          throw NodexNativeError(code: "NOT_RUNNING", message: "请先建立系统 VPN 连接")
        }
        try self.runtime.initializeMacTunnel(scope: self.systemTunnelScope())
        #endif
        var result = try self.runtime.invoke(method, payload: payload)
        if method == "core.snapshot", var snapshot = result as? [String: Any] {
          #if os(macOS)
          if let bytes = NodexProcessMemory.residentBytes {
            snapshot["memory"] = bytes
            snapshot["memorySource"] = "core_process_rss"
          }
          #endif
          self.lifecycle.lock()
          snapshot["packetWriteFailures"] = self.packetWriteFailures
          let failed = self.lastWriteFailed
          self.lifecycle.unlock()
          if failed { snapshot["lastError"] = "最近有系统数据包写入失败，隧道仍在继续处理后续数据" }
          result = snapshot
        }
        completionHandler?(Data(NodexJSON.success(result).utf8))
      } catch { completionHandler?(Data(NodexJSON.failure(error).utf8)) }
    }
  }
}
