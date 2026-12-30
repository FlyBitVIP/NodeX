package com.nodex

import android.content.Context
import android.net.ConnectivityManager
import android.os.Build
import android.os.SystemClock
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.Collections

/** 用当前 VPN 有权读取的连接归属匹配应用规则和统计流量，不根据目标地址或最近使用的应用猜测。 */
internal class NodexTrafficApplications(
  private val owner: (Int, InetSocketAddress, InetSocketAddress) -> Int,
  private val packages: (Int) -> Array<out String>?,
  private val label: (String) -> String,
  private val now: () -> Long = SystemClock::elapsedRealtime,
) {
  // 每次都向系统确认 UID 和唯一包名，避免应用卸载后 UID 被复用。只短暂缓存显示名，
  // 包管理器和资源加载均在缓存锁外执行，其他应用可并行建立连接。
  private data class Label(val packageName: String, val result: String, val expires: Long)
  private val labels = Collections.synchronizedMap(object : LinkedHashMap<Int, Label>(16, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Int, Label>) = size > 128
  })

  fun lookup(protocol: Int, localIP: ByteArray, localPort: Int, remoteIP: ByteArray, remotePort: Int): String {
    return try {
      val local = InetSocketAddress(InetAddress.getByAddress(localIP), localPort)
      val remote = InetSocketAddress(InetAddress.getByAddress(remoteIP), remotePort)
      val uid = owner(protocol, local, remote)
      if (uid < 0) return ""
      // 多个软件包可以共用一个 UID，此时无法确定打开套接字的是哪个应用。
      val name = packages(uid)?.singleOrNull() ?: return ""
      val time = now()
      val cached = labels[uid]
      if (cached != null && cached.packageName == name && time < cached.expires) return cached.result

      // 名称资源缺失仍有确定的包名。包名不含换行，Go 侧只拆分第一个换行符。
      val display = try {label(name).trim().ifEmpty {name}} catch (_: Exception) {name}
      val result = "$name\n$display"
      labels[uid] = Label(name, result, time + 60_000)
      result
    } catch (_: Exception) {
      // 授权撤销和隧道切换都可能与建连并发。统计失败不得影响转发。
      ""
    }
  }

  companion object {
    @Suppress("DEPRECATION")
    fun forVpn(context: Context): NodexTrafficApplications {
      val connectivity = context.getSystemService(ConnectivityManager::class.java)
      val manager = context.packageManager
      return NodexTrafficApplications(
        owner = {protocol, local, remote ->
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && connectivity != null) {
            connectivity.getConnectionOwnerUid(protocol, local, remote)
          } else -1
        },
        packages = manager::getPackagesForUid,
        label = {name -> manager.getApplicationInfo(name, 0).loadLabel(manager).toString()},
      )
    }
  }
}
