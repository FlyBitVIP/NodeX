package com.nodex

import android.security.NetworkSecurityPolicy
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.uimanager.ReactStylesDiffMap
import com.facebook.react.uimanager.ThemedReactContext
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.ServerSocket
import java.net.SocketAddress
import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class PortalAssetsTest {
  @Test fun portalThemeIsAvailableBeforePageScriptsAndUpdatesInPlace() {
    val host = "127.0.0.1"
    assumeTrue(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host))
    assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
    assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val manager = NodexPortalManager()
    lateinit var view: NodexPortalView
    instrumentation.runOnMainSync {
      view = NodexPortalView(ThemedReactContext(BridgeReactContext(context), context, null, -1))
    }
    try {
      ServerSocket(0, 1, InetAddress.getByName(host)).use { origin ->
        val site = JSONArray(listOf("portal-theme-test", "http://$host:${origin.localPort}/prefix")).toString()
        val html = """<!doctype html><script>
          window.initialTheme = window.__NODEX_COLOR_SCHEME__ || 'missing';
          window.addEventListener('nodex-color-scheme', function () {
            window.updatedTheme = window.__NODEX_COLOR_SCHEME__;
          });
        </script>""".trimIndent()
        val request = respond(origin, html, "text/html")
        lateinit var web: WebView
        instrumentation.runOnMainSync {
          manager.updateProperties(view, ReactStylesDiffMap(JavaOnlyMap.of("site", site, "dark", true)))
          web = view.getChildAt(0) as WebView
        }
        assertEquals("GET /prefix/portal?nodex-client=1 HTTP/1.1", request.get(8, TimeUnit.SECONDS).first)
        assertEquals("\"dark\"", awaitPageValue(web, "window.initialTheme"))

        instrumentation.runOnMainSync {
          manager.updateProperties(view, ReactStylesDiffMap(JavaOnlyMap.of("dark", false)))
          assertSame(web, view.getChildAt(0))
        }
        // 仅原文档中的监听器可以产生更新值，用于确认未重新载入网页。
        assertEquals("\"light\"", awaitPageValue(web, "window.updatedTheme"))
      }
    } finally {
      instrumentation.runOnMainSync {view.dispose()}
    }
  }

  @Test fun portalUsesLatestUserAgentOnTheFirstRequestOfEachView() {
    val host = "127.0.0.1"
    assumeTrue(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host))
    // 测试仅在支持多分区的 WebView 上运行，避免占用默认账户分区。
    assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val manager = NodexPortalManager()
    lateinit var view: NodexPortalView
    instrumentation.runOnMainSync {
      view = NodexPortalView(ThemedReactContext(BridgeReactContext(context), context, null, -1))
    }
    try {
      ServerSocket(0, 1, InetAddress.getByName(host)).use { origin ->
        val site = JSONArray(listOf("portal-ua-test", "http://$host:${origin.localPort}/prefix")).toString()
        val requestLine = "GET /prefix/portal?nodex-client=1 HTTP/1.1"
        val initialAgent = "Nodex-test/initial"
        val first = respond(origin, "first")
        instrumentation.runOnMainSync {
          manager.updateProperties(view, ReactStylesDiffMap(JavaOnlyMap.of("site", site, "userAgent", initialAgent)))
        }
        assertEquals(requestLine to initialAgent, first.get(8, TimeUnit.SECONDS))

        val newAgent = "Nodex-test/changed"
        val changed = respond(origin, "changed")
        instrumentation.runOnMainSync {
          manager.updateProperties(view, ReactStylesDiffMap(JavaOnlyMap.of("userAgent", newAgent)))
        }
        assertEquals(requestLine to newAgent, changed.get(8, TimeUnit.SECONDS))
      }
    } finally {
      instrumentation.runOnMainSync {view.dispose()}
    }
  }

  @Test fun usesCurrentSystemSelectorForPrefixedAsset() {
    val host = "127.0.0.1"
    assumeTrue("环回 HTTP 夹具只在允许明文的测试构建中运行", NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host))
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val previousSelector = ProxySelector.getDefault()
    val loopback = InetAddress.getByName(host)
    ServerSocket(0, 1, loopback).use { origin ->
      ServerSocket(0, 1, loopback).use { proxy ->
        // 同一客户端先经代理读取原文，再直连读取 gzip，验证 OkHttp 与 Okio 的透明解压兼容性。
        val originRequest = respond(origin, "direct", gzip = true)
        val proxyRequest = respond(proxy, "proxied")
        val path = "/prefix/assets/chunk.js"
        val url = "http://$host:${origin.localPort}$path"
        try {
          // 模拟 Android 更新 PAC 选择器。只访问两个环回夹具，结束后恢复进程代理选择器。
          ProxySelector.setDefault(selector(Proxy(Proxy.Type.HTTP, InetSocketAddress(loopback, proxy.localPort))))
          val proxyUserAgent = "Nodex-test/1 (proxied)"
          assertEquals("proxied", PortalAssets.read(context, url, proxyUserAgent).data.bufferedReader().use { it.readText() })
          assertEquals("GET $url HTTP/1.1" to proxyUserAgent, proxyRequest.get(5, TimeUnit.SECONDS))

          ProxySelector.setDefault(selector(Proxy.NO_PROXY))
          val directUserAgent = "Nodex-test/2 (direct)"
          assertEquals("direct", PortalAssets.read(context, url, directUserAgent).data.bufferedReader().use { it.readText() })
          assertEquals("GET $path HTTP/1.1" to directUserAgent, originRequest.get(5, TimeUnit.SECONDS))
        } finally {
          ProxySelector.setDefault(previousSelector)
        }
      }
    }
  }

  private fun selector(proxy: Proxy) = object : ProxySelector() {
    override fun select(uri: URI): List<Proxy> = listOf(proxy)
    override fun connectFailed(uri: URI, address: SocketAddress, failure: IOException) = Unit
  }

  private fun awaitPageValue(web: WebView, script: String): String {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
    do {
      val result = CompletableFuture<String?>()
      instrumentation.runOnMainSync {web.evaluateJavascript(script) {result.complete(it)}}
      val value = result.get(2, TimeUnit.SECONDS)
      if (value != null && value != "null") return value
      Thread.sleep(100)
    } while (System.nanoTime() < deadline)
    return "null"
  }

  private fun respond(
    server: ServerSocket,
    body: String,
    type: String = "text/plain",
    gzip: Boolean = false,
  ): FutureTask<Pair<String, String?>> {
    val worker = FutureTask {
      server.soTimeout = 5_000
      server.accept().use { socket ->
        socket.soTimeout = 5_000
        val request = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
        val requestLine = checkNotNull(request.readLine())
        var userAgent: String? = null
        while (true) {
          val header = request.readLine()?.takeIf(String::isNotEmpty) ?: break
          if (header.substringBefore(':').equals("User-Agent", ignoreCase = true)) {
            userAgent = header.substringAfter(':').trim()
          }
        }
        val bytes = body.toByteArray(Charsets.UTF_8)
        val payload = if (gzip) ByteArrayOutputStream().apply {
          GZIPOutputStream(this).use { it.write(bytes) }
        }.toByteArray() else bytes
        val encoding = if (gzip) "Content-Encoding: gzip\r\n" else ""
        val headers = "HTTP/1.1 200 OK\r\nContent-Type: $type\r\n${encoding}Content-Length: ${payload.size}\r\nConnection: close\r\n\r\n"
        socket.getOutputStream().apply {
          write(headers.toByteArray(Charsets.US_ASCII))
          write(payload)
        }
        requestLine to userAgent
      }
    }
    thread(isDaemon = true, block = worker::run)
    return worker
  }
}
