package com.nodex

import java.net.URI
import java.security.MessageDigest

/** 订阅 ID 与完整基址共同决定浏览器存储分区，同一站点的两个账号也不会共用登录态。 */
internal class PortalSite(profile: String, base: String) {
  private val origin = URI(base)
  val prefix = origin.path.orEmpty().trimEnd('/')
  val entry = base.trimEnd('/') + "/portal?nodex-client=1"
  // WebView 文档脚本只能使用确切来源，不能带站点的部署路径。
  val originRule: String get() = "${origin.scheme.lowercase()}://${origin.host.lowercase()}" +
    if (port(origin) == defaultPort(origin)) "" else ":${port(origin)}"
  val partition = "nodex-" + MessageDigest.getInstance("SHA-256")
    .digest((profile + "\u0000" + base).toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

  init {
    require(profile.isNotBlank() && profile.length <= 256 && safeWeb(origin) &&
      origin.query == null && origin.fragment == null && validPath(origin))
  }
  enum class Target { INTERNAL, BROWSER, IMPORT, BLOCK }

  fun classify(value: String): Target {
    if (value.length > 16384) return Target.BLOCK
    val uri = try { URI(value) } catch (_: Exception) { return Target.BLOCK }
    if (uri.scheme.equals("nodex", true) || uri.scheme.equals("clash", true)) {
      return if (uri.rawAuthority.equals("install-config", true) && uri.rawPath.orEmpty() in setOf("", "/") && uri.fragment == null) Target.IMPORT else Target.BLOCK
    }
    if (!safeWeb(uri) || !validPath(uri)) return Target.BLOCK
    if (!uri.scheme.equals(origin.scheme, true) || !uri.host.equals(origin.host, true) || port(uri) != port(origin)) return Target.BROWSER
    val path = uri.path.orEmpty()
    if (prefix.isNotEmpty() && path != prefix && !path.startsWith("$prefix/")) return Target.BROWSER
    // 与面板的客户端支付交接接口一致，短期票据只在用户同意后交给系统浏览器。
    val ticket = path.removePrefix("$prefix/api/guest/client-checkout/")
    if (ticket != path && ticket.matches(Regex("[a-f0-9]{64}")) && uri.query == null && uri.fragment == null) return Target.BROWSER
    return Target.INTERNAL
  }

  private fun safeWeb(uri: URI) = (uri.scheme.equals("https", true) || uri.scheme.equals("http", true)) &&
    !uri.host.isNullOrEmpty() && uri.rawUserInfo == null && uri.port <= 65535 && uri.port != 0
  private fun validPath(uri: URI): Boolean {
    val raw = uri.rawPath.orEmpty()
    return !Regex("%(?:2f|5c|25|00)", RegexOption.IGNORE_CASE).containsMatchIn(raw) &&
      !uri.path.orEmpty().split('/').any { it == "." || it == ".." || '\\' in it || it.any(Char::isISOControl) }
  }
  private fun port(uri: URI) = if (uri.port >= 0) uri.port else defaultPort(uri)
  private fun defaultPort(uri: URI) = if (uri.scheme.equals("https", true)) 443 else 80

  /** FBoard 的 HTML 与异步 JS 块引用站点根部的公共资源。前缀部署仅重定位这些静态 GET。 */
  fun assetAtPrefix(value: String): String? {
    if (prefix.isEmpty() || classify(value) != Target.BROWSER) return null
    val uri = URI(value)
    if (!uri.scheme.equals(origin.scheme, true) || !uri.host.equals(origin.host, true) || port(uri) != port(origin)) return null
    val path = uri.rawPath.orEmpty()
    if (!(path.startsWith("/assets/") || path.startsWith("/images/") || path in setOf("/favicon.png", "/favicon.svg", "/icons.svg"))) return null
    return origin.scheme + "://" + origin.rawAuthority + origin.rawPath.trimEnd('/') + path + (uri.rawQuery?.let { "?$it" } ?: "")
  }
}
