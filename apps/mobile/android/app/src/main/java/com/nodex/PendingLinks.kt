package com.nodex

import android.content.Intent
import org.json.JSONArray

/** 只缓存系统明确发来的订阅导入链接；不记录日志，不持久保存 URL 中的凭据。 */
internal object PendingLinks {
  private const val MAX_PENDING = 8
  private val pending = ArrayDeque<String>()

  @Synchronized fun receive(intent: Intent?) {
    if (intent?.action != Intent.ACTION_VIEW) return
    val uri = intent.data ?: return
    val value = uri.toString()
    if (uri.scheme !in setOf("nodex", "clash") || uri.host != "install-config" || value.length > 16_384) return
    // 冷启动和 singleTask 的新 Intent 共用队列，JS 再进行完整参数与目标 HTTPS 校验。
    if (pending.size == MAX_PENDING) pending.removeFirst()
    pending.addLast(value)
  }

  @Synchronized fun poll(): JSONArray {
    val values = JSONArray()
    while (pending.isNotEmpty()) values.put(pending.removeFirst())
    return values
  }
}
