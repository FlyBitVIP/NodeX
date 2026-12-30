package com.nodex

import android.content.Context
import android.net.ConnectivityManager
import android.net.ProxyInfo
import android.webkit.WebResourceResponse
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.net.ProxySelector
import java.util.concurrent.TimeUnit

/** WebView 无法原地修改请求 URI。只读取同源前缀内的公开文件，不转发凭据、请求体或重定向。 */
internal object PortalAssets {
  private data class Transport(val proxy: ProxyInfo?, val selector: ProxySelector?, val client: OkHttpClient)
  private var transport: Transport? = null

  @Synchronized
  private fun systemClient(context: Context): OkHttpClient {
    val proxy = context.getSystemService(ConnectivityManager::class.java).defaultProxy
    val selector = ProxySelector.getDefault()
    val previous = transport
    if (previous != null && previous.proxy == proxy && previous.selector === selector) return previous.client

    // 系统切换 PAC 时会替换默认选择器，手动代理变更时也要换连接池，避免复用旧路径。
    // 由 Android 逐个网址处理代理、排除列表和 PAC；不把代理地址固定为 Nodex 的监听端口。
    val client = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES)
      .followRedirects(false).followSslRedirects(false).callTimeout(25, TimeUnit.SECONDS)
      .apply { selector?.let { proxySelector(it) } }.build()
    transport = Transport(proxy, selector, client)
    previous?.client?.connectionPool?.evictAll()
    return client
  }

  fun read(context: Context, url: String, userAgent: String? = null): WebResourceResponse {
    val unavailable = { WebResourceResponse("text/plain", "UTF-8", 502, "Asset unavailable", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(byteArrayOf())) }
    return try {
      val request = Request.Builder().url(url).get()
      // 前缀静态资源由原生层读取，使用同一页面的 UA，连接池仍按系统代理复用。
      if (userAgent != null) request.header("User-Agent", userAgent)
      val response = systemClient(context).newCall(request.build()).execute()
      val body = response.body
      if (!response.isSuccessful || body == null) {
        response.close()
        unavailable()
      } else {
        val type = body.contentType()
        // 响应交给 WebView 读完后由其关闭流；不把整个 JS 包或图片复制到内存。
        val headers = mutableMapOf<String, String>()
        for (key in listOf("Cache-Control", "ETag", "Last-Modified", "Content-Security-Policy", "X-Content-Type-Options")) {
          response.header(key)?.let {headers[key] = it}
        }
        WebResourceResponse(type?.let { it.type + "/" + it.subtype }, type?.charset()?.name(), response.code, "OK", headers, body.byteStream())
      }
    } catch (_: Exception) { unavailable() }
  }
}
