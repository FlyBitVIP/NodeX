package com.nodex

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import go.Seq
import io.nodex.core.mobile.Mobile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.URI
import java.util.TimeZone
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Go 内核是进程单例；JS 重载只能重新读取快照，不能重新创建内核实例。 */
internal object NodexRuntime {
  val worker = Executors.newFixedThreadPool(4)
  // 测速与普通操作分池。客户端按用户设置调度，探测不会堵塞启停或诊断。
  // 最多并发探测 16 个节点，队列可容纳订阅切换时重叠的两批任务。
  // 队列满时拒绝新任务，避免占用 RN 调用线程。
  val delayWorker = ThreadPoolExecutor(16, 16, 30, TimeUnit.SECONDS, ArrayBlockingQueue(32)).apply {
    allowCoreThreadTimeOut(true)
  }
  // 快照、外部链接与更新进度使用独立队列，普通下载与测速不会阻塞界面观测。
  val observationWorker = Executors.newSingleThreadExecutor()
  private var initialized = false
  private var observingDNS = false

  private fun syncTrafficTimeZone() {
    val zone = TimeZone.getDefault()
    Mobile.invoke("traffic.timezone", JSONObject().put("name", zone.id).put("offset", zone.getOffset(System.currentTimeMillis()) / 1000).toString())
  }

  private val timeZoneChanges = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      worker.execute {syncTrafficTimeZone()}
    }
  }

  @Synchronized fun ensureInitialized(context: Context) {
    if (initialized) return
    // 首次启动时 Go 从 APK 中的 AAR 资源加载离线库。
    Seq.setContext(context.applicationContext)
    requireOk(Mobile.init(File(context.filesDir, "mihomo").absolutePath))
    syncTrafficTimeZone()
    // 与进程内核同生命周期，只注册一次；停核测速途中切网也需要使旧批次失效。
    observingDNS = NodexVpnService.watchPhysicalDns(context.applicationContext)
    initialized = true
    val filter = IntentFilter(Intent.ACTION_TIMEZONE_CHANGED)
    if (Build.VERSION.SDK_INT >= 33) {
      context.applicationContext.registerReceiver(timeZoneChanges, filter, Context.RECEIVER_EXPORTED)
    } else {
      context.applicationContext.registerReceiver(timeZoneChanges, filter)
    }
  }

  fun invoke(context: Context, method: String, payload: String = "{}", parsed: JSONObject? = null): String {
    // 分流脚本仅处理传入配置，不需要初始化 VPN 或载入现有内核配置。
    if (method == "core.rules.script" || method == "core.rules.scriptSyntax") return Mobile.invoke(method, payload)
    ensureInitialized(context)
    if (method == "core.egress" || method == "core.subscriptionDownload" || method == "resources.prepareRule") {
      val network = PhysicalDns.observationNetwork(context)
      val request = JSONObject(payload).put("physicalNetwork", network?.handle ?: 0L).put("ipv6Only", network?.ipv6Only ?: false)
        .put("physicalDNS", JSONArray(network?.dns.orEmpty()))
      if (method == "core.subscriptionDownload" || method == "resources.prepareRule") {
        // 在宿主查询当前 Android 代理。转发到代理的套接字仍绑定到物理网络。
        request.remove("systemProxy")
        if (method == "resources.prepareRule" || request.optString("route") == "system-proxy") {
          subscriptionProxy(context, request.optString("url"), network?.network)?.let { request.put("systemProxy", it) }
        }
        return Mobile.invoke(method, request.toString())
      }
      val raw = Mobile.invoke(method, request.toString())
      if (JSONObject(raw).optJSONObject("data")?.optString("mode") == "direct" && network != PhysicalDns.observationNetwork(context)) {
        return failure(BridgeFailure("STALE_OPERATION", "直连检测期间联网接口发生变化，请重试"))
      }
      return raw
    }
    val preview = if (method == "core.previewDelay") parsed ?: JSONObject(payload) else null
    if ((preview != null && preview.optString("batchAction") != "release" && (!observingDNS || !preview.has("batchId"))) ||
      (method == "core.nodeDiagnosis" && (parsed ?: JSONObject(payload)).has("config"))) {
      // 首次启动尚未授权 VPN，此时同样需要按实际物理网络展开配置中的 system。
      // 内核在锁内检查状态；已开始连接时保留正在使用的 DNS，拒绝过期的独立测速。
      val updated = Mobile.setSystemDNS(JSONArray(PhysicalDns.read(context)).toString())
      if (!JSONObject(updated).optBoolean("ok")) return updated
    }
    return Mobile.invoke(method, payload)
  }

  private fun subscriptionProxy(context: Context, address: String, physicalNetwork: Network?): String? {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    val input = runCatching { URI.create(address) }.getOrNull() ?: return null
    val host = input.host ?: return null
    if (input.scheme != "http" && input.scheme != "https") return null
    // 规则可以使用 URL Basic Auth，查询系统代理时无需将用户名和密码交给 PAC。
    val target = URI(input.scheme, null, host, input.port, input.path, input.query, null)
    if (manager.defaultProxy == null) {
      // VPN 默认链接可能没有代理配置；优先使用发起连接的物理 Wi-Fi / 移动链路设置。
      val link = physicalNetwork?.let(manager::getLinkProperties) ?: return null
      val proxy = link.httpProxy ?: return null
      val proxyHost = proxy.host ?: return null
      if (proxy.port !in 1..65535 || proxy.exclusionList.orEmpty().any { pattern ->
          val rule = pattern.split('*').joinToString(".*") { Regex.escape(it) }
          Regex(rule, RegexOption.IGNORE_CASE).matches(host)
        }) return null
      return URI("http", null, proxyHost, proxy.port, null, null, null).toASCIIString()
    }
    // 系统 Selector 负责直连例外和 PAC。只执行系统为这个 URL 选择的第一条路由。
    val proxy = ProxySelector.getDefault()?.select(target)?.firstOrNull() ?: return null
    val socket = proxy.address() as? InetSocketAddress ?: return null
    val scheme = when (proxy.type()) {
      Proxy.Type.HTTP -> "http"
      Proxy.Type.SOCKS -> "socks5"
      else -> return null
    }
    return URI(scheme, null, socket.hostString, socket.port, null, null, null).toASCIIString()
  }

  fun requireOk(raw: String): JSONObject {
    val reply = JSONObject(raw)
    if (!reply.optBoolean("ok")) {
      val error = reply.optJSONObject("error")
      throw BridgeFailure(error?.optString("code") ?: "CORE_ERROR", error?.optString("message") ?: "原生操作失败")
    }
    return reply.optJSONObject("data") ?: JSONObject()
  }

  fun success(data: Any? = JSONObject()): String = JSONObject().put("ok", true).put("data", data ?: JSONObject.NULL).toString()

  fun failure(error: Throwable): String {
    val code = if (error is BridgeFailure) error.code else "ANDROID_ERROR"
    // 不拼接调用参数和底层文件正文，防止把订阅或登录凭据带到 UI 日志。
    val message = if (error is BridgeFailure) error.message else "Android 操作失败，请检查系统权限或稍后重试"
    return JSONObject().put("ok", false).put("error", JSONObject().put("code", code).put("message", message)).toString()
  }
}

internal class BridgeFailure(val code: String, message: String) : Exception(message)
