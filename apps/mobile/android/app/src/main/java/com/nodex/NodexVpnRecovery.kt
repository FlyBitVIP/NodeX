package com.nodex

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** 仅系统重建前台服务时使用。运行配置含订阅凭据，独立加密且不进入系统备份。 */
internal class NodexVpnRecovery(private val store: SecureStore) {
  constructor(context: Context) : this(SecureStore(File(context.noBackupFilesDir, "vpn-recovery"), "nodex.vpn-recovery.v1"))

  // 只在 VPN 服务串行队列上访问。内存中不持有配置或凭据，只保存当前基线身份。
  private data class Base(val id: String, val profile: String, val revision: String) {
    fun matches(selection: JSONObject) = profile == selection.optString("profileId") &&
      revision == selection.optString("revision")
  }
  private var base: Base? = null

  private fun baseOf(state: JSONObject): Base? {
    val id = state.optString(BASE_ID).takeIf { it.isNotBlank() } ?: return null
    val start = state.getJSONObject("start")
    return Base(id, start.optString("profileId"), start.getString("revision"))
  }

  fun read(): JSONObject? {
    base = null
    val state = store.get(KEY) as? JSONObject ?: return null
    // 兼容没有基线 ID 的旧记录。第一次修改时会自动补写完整记录。
    val current = baseOf(state) ?: return state
    base = current
    val selection = store.get(SELECTION) as? JSONObject ?: return state
    if (current.id == selection.optString(BASE_ID) && current.matches(selection)) {
      state.getJSONObject("start").put("mode", selection.getString("mode"))
      state.put("selections", selection.getJSONObject("selections"))
    }
    return state
  }

  fun write(state: JSONObject) {
    // 同一订阅版本也能重新连接。每次全量写入都生成新 ID，哪怕系统在两次
    // 文件操作之间杀掉进程，也不会把上一个会话的选择叠加到新配置。
    state.put(BASE_ID, UUID.randomUUID().toString())
    store.set(KEY, state)
    base = baseOf(state)
    runCatching { store.remove(SELECTION) }
  }

  fun writeSelection(selection: JSONObject): Boolean {
    val current = base ?: return false
    if (!current.matches(selection)) return false
    if (selection.isNull("selections")) selection.put("selections", JSONObject())
    store.set(SELECTION, selection.put(BASE_ID, current.id))
    return true
  }

  fun clear() {
    base = null
    try { store.remove(KEY) } finally { store.remove(SELECTION) }
  }

  private companion object {
    const val KEY = "running-session"
    const val SELECTION = "running-selection"
    const val BASE_ID = "recoveryBaseId"
  }
}

/** 与 VPN 同进程但不绑定系统 TUN。系统解除 VPN 绑定时仍可重建此服务并恢复连接。 */
class NodexVpnRecoveryService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val restoring = intent?.action != ACTION_KEEP
    try {
      NodexVpnService.showForeground(this, if (restoring) "正在恢复连接" else "VPN 已连接")
      running = true
      if (restoring) {
        val request = Intent(this, NodexVpnService::class.java).setAction(ACTION_RESTORE)
        ContextCompat.startForegroundService(this, request)
      }
    } catch (_: Exception) {
      Log.w("NodexVpnRecovery", "系统未能续接 VPN 恢复服务")
      stopSelf(startId)
      return START_NOT_STICKY
    }
    return START_STICKY
  }

  override fun onDestroy() {
    running = false
    super.onDestroy()
  }

  companion object {
    const val ACTION_KEEP = "com.nodex.vpn.KEEP"
    const val ACTION_RESTORE = "com.nodex.vpn.RESTORE"
    @Volatile var running = false
      private set
  }
}
