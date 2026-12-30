package com.nodex

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import io.nodex.core.mobile.Mobile
import java.net.Inet6Address
import java.net.InetAddress
import java.util.concurrent.TimeUnit

internal data class VpnRoute(val address: InetAddress, val prefixLength: Int)

// 只按内核最终的包含路由配置网卡，不从本地设置重新推断订阅覆写后的 IPv6 开关。
internal val vpnAddressV6: InetAddress = InetAddress.getByName("fdfe:dcba:9876::1")
internal fun Set<VpnRoute>.includesIPv6() = any { it.address is Inet6Address }

/** 所有 Android 版本均安装同一份分流路由，兼容没有 excludeRoute 的旧系统。 */
internal fun includedVpnRoutes(): Set<VpnRoute> {
  val data = NodexRuntime.requireOk(Mobile.invoke("core.tunRoutes", """{"included":true}"""))
  val routes = data.getJSONArray("routes")
  return (0 until routes.length()).mapTo(mutableSetOf()) { index ->
    val route = routes.getJSONObject(index)
    VpnRoute(InetAddress.getByName(route.getString("address")), route.getInt("prefixLength"))
  }
}

/** TUN 出现不等于本 UID 已切换默认网络；连接成功必须等待系统实际应用 DNS 与路由。 */
internal class VpnNetworkReady(context: Context, private val routes: Set<VpnRoute> = includedVpnRoutes()) {
  private val manager = context.getSystemService(ConnectivityManager::class.java)

  // 白/黑名单变化时 Android 创建新的 NetworkAgent，不能把旧 VPN 的同一组 DNS/路由认成新接口。
  fun current(): Network? = manager.activeNetwork

  fun await(timeoutMillis: Long = 8000, previousNetwork: Network? = null) {
    // Android 8.0 的默认网络回调跟踪系统默认请求，可能始终上报底层 Wi-Fi 或蜂窝网络。
    // establish 和 setTunFd 完成后，VPN 工作线程可读取本 UID 的默认网络。
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
    while (true) {
      val network = manager.activeNetwork
      if (network != null && network != previousNetwork) {
        val caps = manager.getNetworkCapabilities(network)
        val links = manager.getLinkProperties(network)
        // 读取链路属性期间网络可能切换，重读确认已检查的 VPN 仍是默认网络。
        if (matches(caps, links, routes) && network == manager.activeNetwork) return
      }
      val remaining = deadline - System.nanoTime()
      if (remaining <= 0) break
      TimeUnit.NANOSECONDS.sleep(minOf(remaining, TimeUnit.MILLISECONDS.toNanos(100)))
    }
    throw BridgeFailure("VPN_NETWORK_NOT_READY", "系统尚未将默认网络、DNS 和路由交给 VPN，请重新连接")
  }

  companion object {
    internal fun matches(capabilities: NetworkCapabilities?, properties: LinkProperties?, routes: Set<VpnRoute>): Boolean {
      if (capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) != true || properties == null || properties.interfaceName.isNullOrEmpty()) return false
      // 网卡自身的直连路由也会出现在系统列表中，按内核下发的网段判定路由就绪。
      val installed = properties.routes.mapTo(mutableSetOf()) { VpnRoute(it.destination.address, it.destination.prefixLength) }
      // 旧双栈 VPN 也包含全部 IPv4 路由。切换到纯 IPv4 时要等旧的虚拟地址消失。
      val hasAddressV6 = properties.linkAddresses.any { it.address == vpnAddressV6 }
      return hasAddressV6 == routes.includesIPv6() &&
        properties.dnsServers.any {it.hostAddress == "198.18.0.2"} &&
        properties.linkAddresses.any {it.address.hostAddress == "198.18.0.1"} &&
        routes.isNotEmpty() && installed.containsAll(routes)
    }
  }
}
