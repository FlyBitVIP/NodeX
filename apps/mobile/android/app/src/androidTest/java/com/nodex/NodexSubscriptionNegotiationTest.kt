package com.nodex

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** 通过回环 HTTP 服务验证 Android 原生订阅下载和正文跨桥传输。 */
@RunWith(AndroidJUnit4::class)
class NodexSubscriptionNegotiationTest {
  @Test fun downloadsFBoardFormatsUsingConfiguredUserAgent() = downloadFixture(true)
  @Test fun downloadsBase64UrlSharingLinksWithoutChangingBytes() = downloadFixture(false)

  private fun downloadFixture(negotiate: Boolean) {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val expectedAgent = "mihomo.nodex/Android/${BuildConfig.VERSION_NAME} (clash.meta)"
    val requests = CopyOnWriteArrayList<Pair<String?, String?>>()
    val yaml = """
      proxies:
        - {name: Negotiated-Android, type: http, server: 127.0.0.1, port: 18691}
      proxy-groups:
        - {name: QA, type: select, proxies: [Negotiated-Android]}
      rules: ["MATCH,QA"]
    """.trimIndent()
    val raw = if (negotiate) "not-a-protocol://example.invalid\nsocks5://127.0.0.1:18691#fallback" else
      "\uFEFF# 分享链接\r\nhysteria2://test-only@edge.invalid:443?insecure=1#香港\r\nanytls://test-only@edge.invalid:443#大阪\r\n"
    val fallback = Base64.encodeToString(raw.toByteArray(), Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
      .chunked(32).joinToString("\r\n")
    val formats = if (negotiate) listOf(null, "clash_meta") else listOf(null)
    val executor = Executors.newSingleThreadExecutor()
    try {
      ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
        server.soTimeout = 5_000
        val serving = executor.submit {
          repeat(formats.size) {
            server.accept().use { socket ->
              socket.soTimeout = 5_000
              val reader = socket.getInputStream().bufferedReader()
              val lines = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
              val format = if (lines.first().contains("?format=clash_meta ")) "clash_meta" else null
              requests.add(format to lines.firstOrNull { it.startsWith("User-Agent:", true) }?.substringAfter(':')?.trim())
              val body = (if (format == "clash_meta") yaml else fallback).toByteArray(Charsets.UTF_8)
              val panelHeaders = if (negotiate) "api-type: fboard\r\napi-url: https://subscription-qa.invalid\r\n" else ""
              socket.getOutputStream().apply {
                write("HTTP/1.1 200 OK\r\nContent-Length: ${body.size}\r\n${panelHeaders}Connection: close\r\n\r\n".toByteArray())
                write(body)
              }
            }
          }
        }
        for (format in formats) {
          val address = "http://127.0.0.1:${server.localPort}/sub" + (format?.let { "?format=$it" } ?: "")
          val payload = JSONObject().put("url", address).put("route", "direct").put("userAgent", expectedAgent)
          val result = NodexRuntime.requireOk(NodexRuntime.invoke(context, "core.subscriptionDownload", payload.toString()))
          assertEquals(200, result.getInt("status"))
          assertEquals(if (format == null) fallback else yaml, result.getString("text"))
          if (negotiate) assertEquals("fboard", result.getJSONObject("headers").getString("api-type"))
        }
        serving.get(5, TimeUnit.SECONDS)
        assertEquals(formats.map { it to expectedAgent }, requests.toList())
      }
    } finally { executor.shutdownNow() }
  }

  @Test fun usesAndroidSystemProxyOnlyForFallback() {
    val port = InstrumentationRegistry.getArguments().getString("subscriptionProxyPort")?.toIntOrNull()
    assumeTrue("需要隔离测试设备配置回环系统代理", port != null && port in 1..65535)
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val target = "http://192.0.2.7:18751/sub" // 文档保留地址，只允许回环夹具收到请求。
    val executor = Executors.newSingleThreadExecutor()
    try {
      ServerSocket(checkNotNull(port), 1, InetAddress.getByName("127.0.0.1")).use { proxy ->
        proxy.soTimeout = 5_000
        val payload = JSONObject().put("url", target).put("route", "direct").put("userAgent", "Nodex/QA").put("timeout", 600)
        val hits = AtomicInteger()
        val served = executor.submit {
          while (hits.get() == 0) {
            proxy.accept().use { socket ->
              socket.soTimeout = 5_000
              val reader = socket.getInputStream().bufferedReader()
              val firstLine = reader.readLine()
              generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
              if (firstLine == "GET $target HTTP/1.1") {
                hits.incrementAndGet()
                socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK".toByteArray())
              } else {
                // 系统网络验证也可能访问刚设置的全局代理，夹具拒绝转发所有无关流量。
                socket.getOutputStream().write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
              }
            }
          }
        }
        val direct = JSONObject(NodexRuntime.invoke(context, "core.subscriptionDownload", payload.toString()))
        assertTrue("直连不能误用系统代理", !direct.getBoolean("ok") && hits.get() == 0)
        payload.put("route", "system-proxy").put("timeout", 3_000)
        val fallback = NodexRuntime.requireOk(NodexRuntime.invoke(context, "core.subscriptionDownload", payload.toString()))
        assertEquals("OK", fallback.getString("text"))
        served.get(5, TimeUnit.SECONDS)
      }
    } finally { executor.shutdownNow() }
  }

  /** React 实例切换时，两个桥实例可以同时打开同一加密数据文件。测试仅操作专用键。 */
  @Test fun concurrentReadsCannotDiscardAnotherInstanceWrite() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val writer = SecureStore(context)
    val name = "nodex.instrumentation.atomic-write"
    val readers = Executors.newFixedThreadPool(3)
    val ready = CountDownLatch(3)
    val done = AtomicBoolean(false)
    try {
      writer.set(name, "initial")
      val jobs = (1..3).map {
        readers.submit {
          val reader = SecureStore(context)
          ready.countDown()
          while (!done.get()) assertNotNull(reader.get(name))
        }
      }
      assertTrue(ready.await(5, TimeUnit.SECONDS))
      val padding = "x".repeat(16 * 1024)
      for (version in 1..20) {
        val value = "$version:$padding"
        writer.set(name, value)
        assertEquals("并行读取不应丢弃刚刚提交的第 $version 版", value, SecureStore(context).get(name))
      }
      done.set(true)
      jobs.forEach { it.get(10, TimeUnit.SECONDS) }
    } finally {
      done.set(true)
      readers.shutdownNow()
      writer.remove(name)
    }
  }

  /** 实际下载 RPC 直达本机 HTTP 服务，验证 gomobile 正文与响应头跨桥返回。 */
  @Test fun refreshUsesNativeLoopbackHttp() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val body = "c29ja3M1Oi8vMTI3LjAuMC4xOjE4NjkxI2ZhbGxiYWNr"
    val executor = Executors.newSingleThreadExecutor()
    try {
      ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
        server.soTimeout = 10_000
        val serving = executor.submit {
          server.accept().use { socket ->
            val reader = socket.getInputStream().bufferedReader()
            val request = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
            assertTrue(request.any { it.equals("User-Agent: Nodex/QA", ignoreCase = true) })
            socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n" +
              "profile-title: Loopback\r\nConnection: close\r\n\r\n" + body).toByteArray())
          }
        }
        val payload = JSONObject().put("url", "http://127.0.0.1:${server.localPort}/sub")
          .put("route", "direct").put("userAgent", "Nodex/QA")
        val result = NodexRuntime.requireOk(NodexRuntime.invoke(context, "core.subscriptionDownload", payload.toString()))
        assertEquals(200, result.getInt("status"))
        assertEquals(body, result.getString("text"))
        assertEquals("Loopback", result.getJSONObject("headers").getString("profile-title"))
        serving.get(10, TimeUnit.SECONDS)
      }
    } finally { executor.shutdownNow() }
  }
}
