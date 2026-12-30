package com.nodex

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.util.Log
import java.net.Inet4Address
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** 从物理网络读取 DNS，不能把 VPN 自己的劫持地址再次用作上游形成环路。 */
internal object PhysicalDns {
  /** 监听非 VPN 链路。多条回调只排入一个短延迟任务，读取执行时的实际默认链路。 */
  class Watcher(context: Context, private val serial: ScheduledExecutorService, private val refresh: () -> Boolean) {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private val scheduled = AtomicBoolean()
    private var retrySeconds = 1L
    private val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) = changed()
      override fun onLost(network: Network) = changed()
      override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) = changed()
      override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = changed()
    }

    fun start(): Boolean {
      val request = NetworkRequest.Builder()
        .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
      return try {
        manager.registerNetworkCallback(request, callback)
        true
      } catch (_: Exception) {
        Log.w("NodexDNS", "无法监听物理网络变化，仍会在启动时读取 DNS")
        false
      }
    }

    private fun changed() {
      if (!scheduled.compareAndSet(false, true)) return
      serial.schedule({
        scheduled.set(false)
        retrySeconds = 1L
        refreshOrRetry()
      }, 300, TimeUnit.MILLISECONDS)
    }

    // 链路已建立但 DHCP 尚未就绪时主动重读，新的回调立即使旧重试失效。
    private var generation = 0L
    private fun refreshOrRetry() {
      val current = ++generation
      val ready = try { refresh() } catch (_: Exception) { false }
      if (ready) return
      serial.schedule({ if (generation == current) refreshOrRetry() }, retrySeconds, TimeUnit.SECONDS)
      retrySeconds = (retrySeconds * 2).coerceAtMost(8L)
    }
  }

  data class ObservationNetwork(val network: Network, val ipv6Only: Boolean, val dns: List<String>) {
    val handle: Long get() = network.networkHandle
  }
  private fun uplinks(manager: ConnectivityManager): List<Network> {
    val networks = manager.allNetworks.toList()
    val active = manager.activeNetwork
    val candidates = (listOfNotNull(active) + networks).distinct().mapNotNull { network ->
      manager.getNetworkCapabilities(network)?.let { network to it }
    }
    // VPN 的默认网络会随底层传输改变。Wi-Fi 和蜂窝同时已验证时优先选当前传输。
    val vpn = candidates.firstOrNull { (network, caps) ->
      network == active && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }?.second
    return candidates.filter { (_, caps) ->
      !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }.sortedByDescending { (network, caps) ->
      val sameTransport = vpn != null && (
        vpn.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
          vpn.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) && caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR))
      when {
        network == active -> 4
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) -> if (sameTransport) 3 else 2
        sameTransport -> 1
        else -> 0
      }
    }.map { it.first }
  }

  /** 使用有默认路由的非 VPN Network。网络切换会得到不同的 handle，避免串用旧出口缓存。 */
  fun observationNetwork(context: Context): ObservationNetwork? {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    for (network in uplinks(manager)) {
      val links = manager.getLinkProperties(network) ?: continue
      val routes = links.routes.filter { it.isDefaultRoute }
      if (routes.isNotEmpty()) return ObservationNetwork(network, routes.none { it.destination.address is Inet4Address },
        links.dnsServers.mapNotNull { it.hostAddress }.take(8))
    }
    return null
  }

  data class Snapshot(val link: String, val addresses: List<String>)

  fun read(context: Context): List<String> = snapshot(context).addresses

  fun snapshot(context: Context): Snapshot {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    for (network in uplinks(manager)) {
      val properties = manager.getLinkProperties(network) ?: continue
      val addresses = properties.dnsServers.mapNotNull { address ->
        // IPv6 link-local 的 scope id 保留，交由原生 netip/JoinHostPort 正确处理。
        address.hostAddress?.takeIf {
          !address.isAnyLocalAddress && !address.isMulticastAddress &&
            it != "198.18.0.1" && it != "198.18.0.2" && !it.startsWith("fdfe:dcba:9876:", ignoreCase = true)
        }
      }.distinct().take(8)
      // 物理主网络尚未分配 DNS 时等待该网络，不能把查询发到另一个网络。
      if (addresses.isNotEmpty() || properties.routes.any { it.isDefaultRoute }) {
        return Snapshot(network.networkHandle.toString(), addresses)
      }
    }
    return Snapshot("offline", emptyList())
  }
}
