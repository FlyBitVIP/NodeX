package com.nodex

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate

/** 调试调用只走应用进程内的 Go 核心，与系统 VPN 和订阅配置无关。 */
internal object NodexMitm {
  val methods = setOf("mitm.get", "mitm.configure", "mitm.certificate", "mitm.set", "mitm.records", "mitm.clear")
  private const val wrappingKey = "ca-wrap-key"
  private var keyInstalled = false

  @Synchronized
  fun invoke(context: Context, method: String, payload: JSONObject): String {
    if (method !in methods) throw BridgeFailure("UNKNOWN_METHOD", "当前 Android 宿主不支持此操作")
    if (method == "mitm.certificate" || method == "mitm.set" && payload.opt("enabled") == true) {
      installKey(context)
    }
    // 监听由本进程持有，界面不能指定其他进程，也无法直接调用密钥初始化接口。
    payload.remove("ownerPid")
    return NodexRuntime.invoke(context, method, payload.toString())
  }

  private fun installKey(context: Context) {
    if (keyInstalled) return
    val encoded = try {
      val store = SecureStore.forMitm(context)
      val stored = store.get(wrappingKey)
      when (stored) {
        null -> {
          val secret = ByteArray(32).also { SecureRandom().nextBytes(it) }
          try {
            Base64.encodeToString(secret, Base64.NO_WRAP).also { store.set(wrappingKey, it) }
          } finally { secret.fill(0) }
        }
        is String -> stored
        else -> error("调试密钥格式无效")
      }
    } catch (_: Exception) {
      throw BridgeFailure("MITM_KEY", "无法读取设备上的 HTTPS 调试密钥，已保留本地调试设置")
    }
    NodexRuntime.requireOk(NodexRuntime.invoke(context, "mitm.key.setup", JSONObject().put("key", encoded).toString()))
    keyInstalled = true
  }

  @Synchronized
  fun exportCertificate(context: Context): ByteArray {
    val status = NodexRuntime.requireOk(invoke(context, "mitm.get", JSONObject()))
    val certificate = status.optJSONObject("certificate")
      ?: throw BridgeFailure("MITM_CERTIFICATE", "请先生成 HTTPS 调试证书")
    val current = NodexRuntime.requireOk(invoke(context, "mitm.certificate", JSONObject()))
    val pem = current.optString("pem")
    // 解析后只输出单个受校验的 X.509 CA 公共证书，避免把私有文件或任意文本交给系统选择器。
    try {
      val ca = CertificateFactory.getInstance("X.509")
        .generateCertificate(pem.byteInputStream(Charsets.US_ASCII)) as X509Certificate
      val bytes = ca.encoded
      val fingerprint = MessageDigest.getInstance("SHA-256").digest(bytes)
        .joinToString("") { "%02x".format(it.toInt() and 255) }
      if (ca.basicConstraints >= 0 && fingerprint.equals(certificate.optString("fingerprint"), ignoreCase = true)) {
        return bytes
      }
    } catch (_: Exception) {
      // 格式与指纹异常均返回同一证书错误，底层异常可能包含私有路径。
    }
    throw BridgeFailure("MITM_CERTIFICATE", "HTTPS 调试证书无效，无法导出")
  }
}
