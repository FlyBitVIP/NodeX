package com.nodex

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.nodex.core.mobile.Mobile
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.DataInputStream
import java.net.InetSocketAddress
import java.net.Socket

/** 仅在指定模拟器测试端口时运行。比较同应用 UID 的 Android socket 与 Mihomo 真实离线测速。 */
@RunWith(AndroidJUnit4::class)
class NodexNetworkPathTest {
  @Test fun compareRestoredNetworkToHostSocks() {
    val args = InstrumentationRegistry.getArguments()
    val port = args.getString("socksPort")?.toIntOrNull()
    assumeTrue("需要宿主回环 SOCKS5 探针端口", port != null && port in 1..65535)
    // 配合 adb reverse 指向同一台宿主 SOCKS，比较经过模拟器私有网关与仅走回环的路径。
    val host = args.getString("socksHost") ?: "10.0.2.2"
    require(host == "10.0.2.2" || host == "127.0.0.1")
    val endpoint = InetSocketAddress(host, checkNotNull(port))
    val targetPort = 18857
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
    NodexRuntime.ensureInitialized(context)
    assumeTrue("保留已有 VPN 会话", NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).getString("state") == "stopped")
    val network = checkNotNull(connectivity.activeNetwork) { "测试设备没有默认物理网络" }
    assumeTrue("比较路径时需使用物理网络", connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) != true)

    // 独立检查三种连接路径，区分系统路由错误与 SOCKS 协议错误。
    val probes = linkedMapOf<String, () -> String>(
      "Android 默认网络" to { verifySocks(Socket(), endpoint, targetPort) },
      "Android 显式绑定物理网络 $network" to { verifySocks(network.socketFactory.createSocket(), endpoint, targetPort) },
      "Mihomo 独立测速" to {
        val config = "proxies: [{name: PathProbe, type: socks5, server: $host, port: $port}]\nrules: ['MATCH,DIRECT']"
        val payload = JSONObject().put("config", config).put("revision", "android-route-recovery")
          .put("name", "PathProbe").put("timeout", 5_000).put("url", "http://10.0.2.2:$targetPort/probe")
        val reply = NodexRuntime.requireOk(NodexRuntime.invoke(context, "core.previewDelay", payload.toString()))
        "成功 ${reply.getInt("delay")} ms"
      }
    )
    val results = probes.mapValues { (_, probe) -> runCatching(probe) }
    val summary = results.entries.joinToString("\n") { (name, result) -> "$name — ${result.getOrElse { it.toString() }}" }
    Log.i("NodexNetworkPath", "$endpoint\n$summary")
    assertTrue("$endpoint\n$summary", results.values.all { it.isSuccess })
  }

  private fun verifySocks(socket: Socket, endpoint: InetSocketAddress, targetPort: Int): String = socket.use {
    it.soTimeout = 5_000
    var phase = "TCP 建连"
    try {
      it.connect(endpoint, 5_000)
      val input = DataInputStream(it.getInputStream())
      val output = it.getOutputStream()
      phase = "SOCKS5 协商"
      output.write(byteArrayOf(5, 1, 0))
      check(input.readUnsignedShort() == 0x0500)
      phase = "SOCKS5 CONNECT"
      output.write(byteArrayOf(5, 1, 0, 1, 10, 0, 2, 2, (targetPort shr 8).toByte(), targetPort.toByte()))
      // 本机夹具按 IPv4 返回绑定地址，占 10 字节。
      val reply = ByteArray(10)
      input.readFully(reply)
      check(reply[0].toInt() == 5 && reply[1].toInt() == 0 && reply[3].toInt() == 1)
      phase = "HTTP HEAD"
      output.write("HEAD /probe HTTP/1.1\r\nHost: 10.0.2.2:$targetPort\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
      val status = input.bufferedReader(Charsets.US_ASCII).readLine()
      check(status?.contains(" 204 ") == true) { status ?: "上游未返回状态行" }
      "$status，本地地址 ${it.localAddress.hostAddress}"
    } catch (error: Exception) {
      throw AssertionError("$phase 失败，本地地址 ${it.localAddress.hostAddress}，${error.message}", error)
    }
  }
}
