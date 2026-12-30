package com.nodex

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import io.nodex.core.mobile.Mobile
import io.nodex.core.mobile.TunHandler
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** 应用范围变更不经过 onStartCommand。只有恢复也失败时才撤下磁贴及桌面组件的连接状态。 */
internal inline fun restoreAppAccessTunnel(restore: () -> Unit, onLost: () -> Unit) {
  try {
    restore()
  } catch (_: Throwable) {
    NodexTileState.setRunning(false)
    onLost()
    throw BridgeFailure("APP_ACCESS_RESTORE_FAILED", "应用访问控制未保存，旧 VPN 未能恢复，请重新连接")
  }
}

/** 系统 VPN 与 Go TUN 的所有权在此管理；关闭 React 页面或 Activity 不停止该服务。 */
class NodexVpnService : VpnService() {
  @Volatile private var ownsSession = false
  @Volatile private var revoked = false
  @Volatile private var latestStartId = 0
  private val recovery by lazy {NodexVpnRecovery(this)}
  // 轮到此实例处理磁贴冷启动时才有值；旧任务不得停止后来新建的服务实例。
  private var tileRequest: Pair<String, Int>? = null
  // 只在 serial 上读写，记录系统已接管的有效名单，供连接失败时恢复。
  private var activeTunAccess: VpnAppAccess? = null
  private val trafficApplications by lazy {NodexTrafficApplications.forVpn(this)}
  // JNI 必须持有强引用，不能让 protect 回调在隧道仍工作时被 GC。
  private val tunHandler = object : TunHandler {
    override fun protect(fd: Int): Boolean = this@NodexVpnService.protect(fd)

    override fun trafficApplication(protocol: Int, localIP: ByteArray, localPort: Int, remoteIP: ByteArray, remotePort: Int): String =
      trafficApplications.lookup(protocol, localIP, localPort, remoteIP, remotePort)
  }

  override fun onCreate() {
    super.onCreate()
    // 与 onDestroy 在同一队列交接。主线程可能在旧实例的销毁任务执行前已创建新实例。
    serial.execute {active = this}
  }

  private fun foreground(text: String) = showForeground(this, text)

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    latestStartId = startId
    val requestId = intent?.getStringExtra("requestId")
    val request = requestId?.let { requests.remove(it) }
    if (request == null) {
      if (intent != null && requestId == null && intent.action != NodexVpnRecoveryService.ACTION_RESTORE) {
        // 系统绑定和未启用的 always-on 不使用后台恢复路径。
        if (!ownsSession) finishCommand(startId)
        return if (ownsSession) START_STICKY else START_NOT_STICKY
      }
      return restartCommand(startId, intent?.getStringExtra("action") == "stop")
    }
    try {foreground("正在处理连接请求")} catch (error: Throwable) {
      if (!ownsSession) stopSelf(startId)
      request.complete(NodexRuntime.failure(error))
      return if (ownsSession) START_STICKY else START_NOT_STICKY
    }
    serial.execute {
      try {
        if (active !== this) throw BridgeFailure("SERVICE_REPLACED", "VPN 服务实例已改变，请重新读取状态")
        if (request.action == "prepareTile") {
          // 点击系统面板快捷开关后立即创建 VPN 前台服务，避免 JS 冷启动超出系统允许的启动时限。
          // JS 就绪后将完整订阅交给 start，内核只在配置就绪后启动。
          val id = request.payload.getString("controlTileId")
          NodexTileState.requireCurrent(id)
          if (ownsSession && snapshot().optBoolean("tun")) {
            NodexTileState.setRunning(true)
            NodexTileState.finishStart(id)
          }
          else {
            tileRequest = id to startId
            startService(Intent(this, NodexTileTaskService::class.java).putExtra("requestId", id))
          }
          request.complete(NodexRuntime.success())
          return@execute
        }
        NodexRuntime.ensureInitialized(this)
        val result = when (request.action) {
          "start" -> startCore(request.payload)
          "attachTun" -> {
            if (request.payload.has("controlTileId")) NodexTileState.beginApplying(request.payload.getString("controlTileId"))
            attachTun(); ownsSession = true; Mobile.invoke("core.snapshot", "{}")
          }
          "detachTun" -> {detachTun(); Mobile.invoke("core.snapshot", "{}")}
          "stop" -> stopCore(startId)
          else -> throw BridgeFailure("INVALID_COMMAND", "VPN 服务命令无效")
        }
        val resultData = NodexRuntime.requireOk(result)
        if (request.action == "start" || request.action == "attachTun" || request.action == "stop") {
          // 显式启动或停止内核会取消上一实例等待中的自动清理。
          pendingSystemStop = null
        }
        if (request.action != "stop") {
          val current = resultData
          if (current.optString("state") == "running") {
            if (ownsSession) saveRecovery()
            showConnected(current)
            if (ownsSession) keepRecoveryService(current)
          } else {
            ownsSession = false
            finishCommand(startId)
          }
        }
        NodexTileState.setRunning(ownsSession && resultData.optBoolean("tun"))
        request.complete(result)
      } catch (error: Throwable) {
        request.complete(NodexRuntime.failure(error))
        // 失败不得清理其他请求已经建立的核心；只在确定没有运行服务时结束通知。
        val actual = runCatching { snapshot() }.getOrNull()
        val running = actual?.optString("state") == "running"
        NodexTileState.setRunning(running && ownsSession && actual?.optBoolean("tun") == true)
        if (!running && !ownsSession) finishCommand(startId)
        else try {foreground("连接操作失败，请在应用中查看状态")} catch (_: Throwable) {}
      }
    }
    // 系统回收进程时会重建前台服务；正常断开仍通过 stopSelfResult 结束。
    return START_STICKY
  }

  private fun showConnected(current: JSONObject) {
    foreground(if (current.optBoolean("tun")) "VPN 已连接" else "内核运行中，系统 VPN 未接管")
  }

  private fun keepRecoveryService(current: JSONObject) {
    if (!current.optBoolean("tun") || NodexVpnRecoveryService.running) return
    // 部分 Android 会先解除已关闭 TUN 的系统绑定，VPN 服务因此可能进不了系统重建队列。
    // 配套服务独立接收系统重建，两者共用同一条前台通知。
    val intent = Intent(this, NodexVpnRecoveryService::class.java).setAction(NodexVpnRecoveryService.ACTION_KEEP)
    runCatching {ContextCompat.startForegroundService(this, intent)}.onFailure { Log.w(TAG, "无法启动 VPN 恢复服务") }
  }

  private fun saveRecovery(selectionOnly: Boolean = false) {
    if (selectionOnly) {
      // 记录格式不支持增量更新、基线不匹配或增量写入失败时保存完整配置。
      val saved = runCatching {
        recovery.writeSelection(NodexRuntime.requireOk(Mobile.exportVpnSelection()))
      }
      if (saved.getOrDefault(false)) return
    }
    try {
      recovery.write(NodexRuntime.requireOk(Mobile.exportVpnRecovery()))
    } catch (_: Exception) {
      // 密钥暂不可用时保留当前连接，但不能恢复一份已经过期的运行配置。
      Log.w(TAG, "未能保存当前 VPN 恢复状态")
      clearRecovery()
    }
  }

  private fun clearRecovery() {
    runCatching {recovery.clear()}.onFailure { Log.w(TAG, "未能清理 VPN 恢复状态") }
  }

  private fun restartCommand(startId: Int, stopping: Boolean): Int {
    if (!stopping && ownsSession) {
      // 两个前台服务可能先后被系统重建，后到的恢复请求只刷新当前通知。
      serial.execute {if (active === this && ownsSession) runCatching {showConnected(snapshot())}}
      return START_STICKY
    }
    try {foreground(if (stopping) "正在断开连接" else "正在恢复连接")} catch (_: Exception) {
      if (!ownsSession) finishCommand(startId)
      return if (ownsSession) START_STICKY else START_NOT_STICKY
    }
    serial.execute {
      if (active !== this || revoked || latestStartId != startId) return@execute
      if (stopping) {
        // 进程可能在收到显式断开前被回收。系统仍可重送不含敏感数据的断开意图。
        if (ownsSession) runCatching {stopCore(startId)}
        else {clearRecovery(); finishCommand(startId)}
      } else if (!ownsSession) restoreSession(startId)
    }
    return START_STICKY
  }

  private fun restoreSession(startId: Int, attempt: Int = 1) {
    var restoringCore = false
    networkOperations.incrementAndGet()
    try {
      val saved = recovery.read()
      if (saved == null || prepare(this) != null) {
        if (saved != null) clearRecovery()
        finishCommand(startId)
        return
      }
      val tun = saved.getJSONObject("start").getBoolean("tun")
      NodexRuntime.ensureInitialized(this)
      restoringCore = true
      // 新进程先取当前物理 DNS，再恢复连接及策略选择，最后才建立系统 TUN。
      NodexRuntime.requireOk(Mobile.setSystemDNS(JSONArray(PhysicalDns.read(this)).toString()))
      NodexRuntime.requireOk(Mobile.restoreVpnRecovery(saved.toString()))
      if (revoked) throw BridgeFailure("VPN_PERMISSION_REQUIRED", "VPN 权限已撤销")
      if (tun) attachTun()
      pendingSystemStop = null
      ownsSession = true
      val current = snapshot()
      showConnected(current)
      keepRecoveryService(current)
      NodexTileState.setRunning(current.optBoolean("tun"))
    } catch (error: Exception) {
      if (restoringCore) releaseOwnedCore()
      // 进程刚被拉起时，底层网络的 DNS 或 VPN 路由可能仍未就绪。短时重试，期间用户操作优先。
      val transient = error is BridgeFailure && error.code in setOf("SYSTEM_DNS_UNAVAILABLE", "VPN_NETWORK_NOT_READY", "RESOURCE_BUSY")
      if (transient && attempt < 3 && !revoked && latestStartId == startId) {
        serial.schedule({
          if (active === this && !revoked && !ownsSession && latestStartId == startId) restoreSession(startId, attempt + 1)
        }, 2, TimeUnit.SECONDS)
        return
      }
      Log.w(TAG, "后台 VPN 恢复失败")
      clearRecovery()
      finishCommand(startId)
    } finally {
      networkOperations.decrementAndGet()
    }
  }

  private fun snapshot(): JSONObject = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))

  private fun startCore(payload: JSONObject): String {
    networkOperations.incrementAndGet()
    try {return startCoreAndWait(payload)} finally {networkOperations.decrementAndGet()}
  }

  private fun startCoreAndWait(payload: JSONObject): String {
    val before = snapshot()
    val wasRunning = before.optString("state") == "running"
    // 恢复旧订阅只能接手已停止的隧道，避免迟到的恢复请求覆盖新连接。
    if (payload.optBoolean("restoreIfStopped") && before.optString("state") !in setOf("stopped", "error")) {
      throw BridgeFailure("PROFILE_CHANGED", "连接状态已改变，未覆盖当前连接")
    }
    payload.remove("restoreIfStopped")
    val refreshRevision = payload.optString("refreshRevision")
    if (refreshRevision.isNotEmpty() && (!wasRunning || before.optString("revision") != refreshRevision)) {
      throw BridgeFailure("PROFILE_CHANGED", "运行配置已改变，未应用过期的订阅刷新")
    }
    if (!wasRunning) {
      // 在停止状态传入 Android 的物理 DNS，避免 VPN 建立后读到自身的 DNS。
      // 空列表也交给核心判断：显式 DNS 的订阅仍可使用，依赖 system 的配置必须明确报错。
      NodexRuntime.requireOk(Mobile.setSystemDNS(JSONArray(PhysicalDns.read(this)).toString()))
    }
    // 内核在活动隧道中校验并应用候选配置，避免重复传输和解析订阅。
    val hotSwitch = wasRunning && refreshRevision.isNotEmpty() && payload.optBoolean("switchProfile") &&
      before.optJSONObject("capabilities")?.optBoolean("profileHotReload") == true
    if (!hotSwitch) NodexRuntime.requireOk(Mobile.invoke("core.validate", payload.toString()))
    val revisionChanged = before.optString("revision") != payload.optString("revision")
    val confirmed = payload.optBoolean("confirmReconnect")
    val hadTun = before.optBoolean("tun")
    val previousAccess = activeTunAccess
    // 核心根据有效配置哈希及端口预检判断是否真正重建，并在 stopLocked 中回收 TUN。
    // revision 可能只反映一次订阅刷新；若在此先拆 TUN，会中断内容相同的现有连接。
    val needsTun = refreshRevision.isEmpty() || hadTun
    val access = when {
      !needsTun -> null
      hotSwitch && previousAccess != null -> previousAccess
      else -> NodexAppAccess.read(this).resolve(this)
    }
    val options = JSONObject(payload.toString()).put("tun", needsTun)
    if (payload.has("controlTileId")) NodexTileState.beginApplying(payload.getString("controlTileId"))
    val response = Mobile.invoke("core.start", options.toString())
    val reply = JSONObject(response)
    if (!reply.optBoolean("ok")) {
      // Go 在候选启动失败后会恢复旧核心，Android 需恢复相应系统 TUN。
      val restored = snapshot()
      if (hadTun && restored.optString("state") == "running" && !restored.optBoolean("tun")) {
        attachStartedSession(previousAccess ?: access, releaseOnFailure = true)
      }
      return response
    }
    if (access != null && reply.optJSONObject("data")?.optBoolean("tun") != true) {
      // 原会话已启用 TUN 时，网卡接管失败需停止重建后的代理。
      // 仅运行代理的同配置会话可能由其他入口使用，不随本次接管失败而停止。
      attachStartedSession(access, releaseOnFailure = !wasRunning || hadTun || (revisionChanged && confirmed))
      return Mobile.invoke("core.snapshot", "{}")
    }
    ownsSession = true
    return response
  }

  private fun attachStartedSession(access: VpnAppAccess?, releaseOnFailure: Boolean) {
    try {
      attachTun(access)
      ownsSession = true
    } catch (error: Throwable) {
      if (releaseOnFailure) {
        // core.start 已接管本次会话。建卡期间可能启动资源下载，失败也要走完整清理。
        clearRecovery()
        releaseOwnedCore()
      }
      throw error
    }
  }

  private fun attachTun(access: VpnAppAccess? = null) {
    networkOperations.incrementAndGet()
    try {
      val state = snapshot()
      if (state.optBoolean("tun")) {
        VpnNetworkReady(this).await()
        return
      }
      if (state.optString("state") != "running") throw BridgeFailure("NOT_RUNNING", "请先启动内核")
      establishTun(access ?: NodexAppAccess.read(this).resolve(this))
    } finally {
      networkOperations.decrementAndGet()
    }
  }

  private fun establishTun(access: VpnAppAccess, replacing: Boolean = false, onEstablished: () -> Unit = {}) {
    if (prepare(this) != null) throw BridgeFailure("VPN_PERMISSION_REQUIRED", "系统 VPN 授权已失效，请重新授权")
    val builder = Builder().setSession(getString(R.string.app_name)).setMtu(1500)
      .addAddress("198.18.0.1", 30).addDnsServer("198.18.0.2")
    val routes = includedVpnRoutes()
    // 未启用时不设置 IPv6 地址、路由或 DNS，让系统阻止该地址族从底层网络绕出。
    if (routes.includesIPv6()) builder.addAddress(vpnAddressV6, 126)
    for (route in routes) builder.addRoute(route.address, route.prefixLength)
    val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    builder.setConfigureIntent(open)
    if (Build.VERSION.SDK_INT >= 29) builder.setMetered(false)
    val applied = access.applyTo(builder, packageName)
    val readiness = VpnNetworkReady(this, routes)
    val previousNetwork = if (replacing && applied != activeTunAccess) readiness.current() else null
    val descriptor = builder.establish() ?: throw BridgeFailure("VPN_ESTABLISH_FAILED", "系统未建立 VPN，可能已撤销授权")
    descriptor.use {
      // 系统成功建立新接口后才会停用旧接口。成功前保持旧 FD 和内核连接。
      onEstablished()
      if (replacing) detachTun()
      val fd = it.detachFd()
      // detach 后整数 FD 在成功和失败时都交给 Go 释放，Java 不再次 close 同一个 FD。
      NodexRuntime.requireOk(Mobile.setTunFd(fd, tunHandler))
    }
    try {readiness.await(previousNetwork = previousNetwork)} catch (error: Throwable) {
      // 仅清理本次新建的 TUN；已有同配置核心不因平台就绪失败被停止。
      detachTun()
      throw error
    }
    activeTunAccess = applied
  }

  private fun detachTun() {
    NodexRuntime.requireOk(Mobile.stopTunFd())
    activeTunAccess = null
  }

  private fun replaceTun(access: VpnAppAccess, previous: VpnAppAccess, persist: () -> Unit) {
    networkOperations.incrementAndGet()
    var systemChanged = false
    try {
      establishTun(access, replacing = true) {systemChanged = true}
      persist()
    } catch (error: Throwable) {
      if (systemChanged) {
        restoreAppAccessTunnel({
          establishTun(previous, replacing = snapshot().optBoolean("tun"))
        }) {
          // 若系统已切换接口又撤销授权，不能继续将失效的旧 FD 报告为已连接。
          runCatching {detachTun()}
          clearRecovery()
          runCatching {foreground("内核运行中，系统 VPN 未接管")}
        }
      }
      throw error
    } finally {
      networkOperations.decrementAndGet()
    }
  }

  private fun finishCommand(startId: Int) {
    // 系统可能已送达下一条启动请求；旧命令只能结束自己的服务启动序号。
    if (stopSelfResult(startId)) {
      stopService(Intent(this, NodexVpnRecoveryService::class.java))
      stopForeground(STOP_FOREGROUND_REMOVE)
    }
  }

  private fun stopCore(startId: Int): String {
    val reply = Mobile.invoke("core.stop", "{}")
    NodexRuntime.requireOk(reply)
    clearRecovery()
    activeTunAccess = null
    ownsSession = false
    finishCommand(startId)
    return reply
  }

  /** 仅在 serial 队列中释放本实例启动的内核，包括已启动、但尚未完成系统建卡的会话。 */
  private fun releaseOwnedCore() {
    ownsSession = false
    NodexTileState.setRunning(false)
    activeTunAccess = null
    val token = Any()
    pendingSystemStop = token
    fun stopWhenReady() {
      // 该闭包不持有 Activity；生命周期命令和重试共用 serial，新接管的连接优先。
      if (pendingSystemStop !== token) return
      val reply = JSONObject(Mobile.invoke("core.stop", "{}"))
      if (!reply.optBoolean("ok")) {
        // 内核忙碌或停止失败时优先释放系统网卡。
        Mobile.stopTunFd()
        if (reply.optJSONObject("error")?.optString("code") == "RESOURCE_BUSY") {
          serial.schedule({stopWhenReady()}, 500, TimeUnit.MILLISECONDS)
          return
        }
        Log.w(TAG, "已请求归还 VPN 网卡，但内核没有确认完成停机")
      }
      pendingSystemStop = null
    }
    stopWhenReady()
  }

  override fun onRevoke() {
    // 系统撤销 VPN 授权后释放网卡并同步断开状态。
    revoked = true
    NodexTileState.cancelStart()
    serial.execute {
      if (active === this) {
        clearRecovery()
        if (ownsSession) releaseOwnedCore()
        stopService(Intent(this, NodexVpnRecoveryService::class.java))
      }
    }
    super.onRevoke()
  }

  override fun onDestroy() {
    serial.execute {
      if (active === this) {
        if (ownsSession) releaseOwnedCore()
        active = null
      }
    }
    super.onDestroy()
  }

  companion object {
    private const val CHANNEL = "nodex-vpn"
    private const val NOTIFICATION = 3407
    private const val TAG = "NodexVpnService"
    private val serial = Executors.newSingleThreadScheduledExecutor()
    // 只在 serial 上读取和更新；连续多次销毁或重连最多保留一个有效的清理请求。
    private var pendingSystemStop: Any? = null
    private data class Request(val action: String, val payload: JSONObject, val complete: (String) -> Unit)
    private val requests = ConcurrentHashMap<String, Request>()
    private var active: NodexVpnService? = null
    private val networkOperations = AtomicInteger()

    /** 由进程单例初始化一次，回调只持有应用上下文，始终在生命周期队列上判断当前会话。 */
    internal fun watchPhysicalDns(context: Context): Boolean =
      PhysicalDns.Watcher(context, serial) {
        val service = active
        val snapshot = PhysicalDns.snapshot(context)
        val payload = JSONObject().put("link", snapshot.link)
          .put("addresses", JSONArray(snapshot.addresses)).toString()
        if (service?.ownsSession == true) {
          if (!service.revoked) {
            NodexRuntime.requireOk(Mobile.refreshSystemDNS(payload))
          }
        } else {
          // 系统仍在清理旧会话时由内核拒绝停机写入，不干预连接。
          Mobile.setSystemDNS(payload)
        }
        snapshot.addresses.isNotEmpty() || snapshot.link == "offline" || service?.ownsSession != true
      }.start()

    internal fun showForeground(service: Service, text: String) {
      if (Build.VERSION.SDK_INT >= 26) {
        service.getSystemService(NotificationManager::class.java).createNotificationChannel(
          NotificationChannel(CHANNEL, "Nodex VPN", NotificationManager.IMPORTANCE_LOW)
        )
      }
      val open = PendingIntent.getActivity(service, 0, Intent(service, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
      val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(service, CHANNEL) else Notification.Builder(service)
      val notification = builder.setContentTitle(service.getString(R.string.app_name)).setContentText(text)
        .setSmallIcon(R.drawable.ic_nodex_vpn).setContentIntent(open)
        .setOngoing(true).setCategory(Notification.CATEGORY_SERVICE).build()
      if (Build.VERSION.SDK_INT >= 34) service.startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
      else service.startForeground(NOTIFICATION, notification)
    }

    /** Go 已持有 FD 但系统默认网络尚未确认时，UI 只能看到正在连接。 */
    fun publicSnapshot(raw: String): String {
      if (networkOperations.get() == 0) return raw
      val reply = JSONObject(raw)
      val data = reply.optJSONObject("data")
      if (reply.optBoolean("ok") && data?.optString("state") == "running") data.put("state", "starting")
      return reply.toString()
    }

    fun submit(context: Context, action: String, payload: JSONObject, complete: (String) -> Unit) {
      val id = UUID.randomUUID().toString()
      if (action == "stop") NodexTileState.cancelStart()
      val lifecycle = action != "prepareTile"
      if (lifecycle) NodexTileState.nativeRequested()
      val finish: (String) -> Unit = { reply ->
        if (lifecycle) NodexTileState.nativeFinished()
        complete(reply)
      }
      requests[id] = Request(action, payload, finish)
      try {ContextCompat.startForegroundService(context, Intent(context, NodexVpnService::class.java).putExtra("requestId", id).putExtra("action", action))}
      catch (error: Throwable) {requests.remove(id); finish(NodexRuntime.failure(error))}
    }

    fun mutateCore(context: Context, method: String, payload: String, complete: (String) -> Unit) {
      // 连接参数和启停共用队列；只在改动已被核心接受后覆盖恢复状态。
      serial.execute {
        try {
          val reply = NodexRuntime.invoke(context, method, payload)
          if (JSONObject(reply).optBoolean("ok")) {
            active?.takeIf { it.ownsSession }?.saveRecovery(method == "core.select" || method == "core.mode")
          }
          complete(reply)
        } catch (error: Exception) {complete(NodexRuntime.failure(error))}
      }
    }

    fun connectFromTile(context: Context) {
      val id = NodexTileState.beginStart() ?: return
      submit(context, "prepareTile", JSONObject().put("controlTileId", id)) { raw ->
        JSONObject(raw).optJSONObject("error")?.let { error ->
          NodexTileState.reportStartError(context, id, error.optString("message"))
          NodexTileState.finishStart(id)
        }
      }
    }

    fun refreshTileConnection() {
      serial.execute {
        val service = active
        if (service == null || !service.ownsSession) NodexTileState.setRunning(false)
        else runCatching { service.snapshot() }.onSuccess {
          NodexTileState.setRunning(it.optString("state") == "running" && it.optBoolean("tun"))
        }
      }
    }

    fun finishTileTask(id: String) {
      NodexTileState.finishStart(id)
      serial.execute {
        // 只结束磁贴创建的空服务；后续 App 或磁贴发起的启动持有自己的 startId。
        active?.let {
          val (owner, startId) = it.tileRequest ?: return@execute
          if (id != owner) return@execute
          it.tileRequest = null
          if (!it.ownsSession) it.finishCommand(startId)
        }
      }
    }

    fun saveAppAccess(context: Context, payload: JSONObject, complete: (String) -> Unit) {
      // 保存和启停共用队列。离线时仅写设置，不启动服务、请求 VPN 授权或显示通知。
      serial.execute {
        try {
          val next = AppAccessPolicy.parse(payload, context.packageName)
          val effective = next.resolve(context)
          val previous = NodexAppAccess.read(context)
          val service = active?.takeIf {it.ownsSession && it.snapshot().optBoolean("tun")}
          val current = service?.let {it.activeTunAccess ?: previous.resolve(context)}
          val persist = {if (previous != next) NodexAppAccess.write(context, next)}
          if (service != null && current != null && current != effective) service.replaceTun(effective, current, persist)
          else persist()
          complete(NodexRuntime.success(next.toJson()))
        } catch (error: Throwable) {complete(NodexRuntime.failure(error))}
      }
    }
  }
}
