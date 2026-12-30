package com.nodex

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.widget.Toast
import org.json.JSONObject
import java.util.UUID

/** 与 VPN 服务同进程。只缓存运行状态，不在磁盘保存过期连接状态或第二份订阅。 */
internal object NodexTileState {
  private val main = Handler(Looper.getMainLooper())
  private var nativeCommands = 0
  private var startId: String? = null
  private var applying = false
  private var running = false
  private var error = ""
  private val listeners = mutableSetOf<() -> Unit>() // 仅在主线程注册和移除。

  data class Status(val running: Boolean, val busy: Boolean, val error: String)
  // VPN 已就绪即可断开；后台 JS 还在同步节点选择时不锁住已接管的系统开关。
  @Synchronized fun status() = Status(running, nativeCommands > 0 || startId != null && !running, error)
  fun addListener(listener: () -> Unit) { listeners.add(listener) }
  fun removeListener(listener: () -> Unit) { listeners.remove(listener) }
  private fun changed() { main.post { listeners.toList().forEach { it() } } }

  @Synchronized fun beginStart(): String? {
    if (running || nativeCommands > 0 || startId != null) return null
    val id = UUID.randomUUID().toString()
    startId = id
    applying = false
    error = ""
    changed()
    return id
  }

  @Synchronized fun isCurrent(id: String) = startId == id

  @Synchronized fun requireCurrent(id: String) {
    if (id.isEmpty() || startId != id) throw BridgeFailure("TILE_CANCELLED", "本次系统开关操作已取消")
  }

  /** 启动校验可能跨越超时或撤权；在真正接管 VPN 前重新领取该次操作。 */
  @Synchronized fun beginApplying(id: String) {
    requireCurrent(id)
    applying = true
  }

  @Synchronized fun finishStart(id: String) {
    if (startId != id) return
    cancelStart()
  }

  @Synchronized fun cancelStart() {
    startId = null
    applying = false
    changed()
  }

  @Synchronized fun timeout(context: Context, id: String): Boolean {
    // 已在原生队列实际启动的连接受 VPN 服务管理，不因 JS 初始化看门狗中断。
    if (startId != id || applying) return false
    reportError(context, "连接服务启动超时，请重试")
    finishStart(id)
    return true
  }

  @Synchronized fun reportStartError(context: Context, id: String, message: String) {
    if (startId == id) reportError(context, message)
  }
  @Synchronized fun nativeRequested() {
    nativeCommands++
    error = ""
    changed()
  }

  @Synchronized fun nativeFinished() {
    nativeCommands--
    changed()
  }

  @Synchronized fun setRunning(value: Boolean) {
    if (running == value && (!value || error.isEmpty())) return
    running = value
    if (value) error = ""
    changed()
  }

  @Synchronized fun reportError(context: Context, message: String) {
    error = message.ifBlank { "连接操作失败，请打开 Nodex 查看" }
    val text = error
    main.post { Toast.makeText(context.applicationContext, text, Toast.LENGTH_LONG).show() }
    changed()
  }
}

/** 系统负责绑定该服务；展开面板只更新磁贴，点按时才请求 VPN 或加载客户端。 */
class NodexTileService : TileService() {
  private val render: () -> Unit = {
    val status = NodexTileState.status()
    val detail = when {
      status.busy -> if (status.running) "正在处理连接" else "正在连接"
      status.running -> "已连接"
      status.error.isNotEmpty() -> status.error
      else -> "未连接"
    }
    qsTile?.apply {
      state = when {
        status.busy -> Tile.STATE_UNAVAILABLE
        status.running -> Tile.STATE_ACTIVE
        else -> Tile.STATE_INACTIVE
      }
      val title = getString(R.string.app_name)
      label = title
      contentDescription = "$title，$detail"
      if (Build.VERSION.SDK_INT >= 29) subtitle = detail
      if (Build.VERSION.SDK_INT >= 30) stateDescription = detail
      updateTile()
    }
  }

  override fun onStartListening() {
    super.onStartListening()
    NodexTileState.addListener(render)
    render()
    NodexVpnService.refreshTileConnection()
  }

  override fun onStopListening() {
    NodexTileState.removeListener(render)
    super.onStopListening()
  }

  override fun onClick() {
    super.onClick()
    if (isLocked) unlockAndRun { toggle() } else toggle()
  }

  @Suppress("DEPRECATION")
  private fun toggle() {
    val status = NodexTileState.status()
    if (status.busy) return
    if (status.running) {
      disconnectFromSystemSurface(this)
      return
    }
    if (VpnService.prepare(this) == null) {
      NodexVpnService.connectFromTile(this)
      return
    }
    // 只有系统授权必须展示 Activity。授权 Activity 不导出，外部应用不能借此启动 VPN。
    val intent = Intent(this, NodexTilePermissionActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    if (Build.VERSION.SDK_INT >= 34) {
      startActivityAndCollapse(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE))
    } else startActivityAndCollapse(intent)
  }
}

internal const val WIDGET_DISCONNECT = "com.nodex.widget.DISCONNECT"

internal fun disconnectFromSystemSurface(context: Context) {
  NodexVpnService.submit(context, "stop", JSONObject()) { result ->
    JSONObject(result).optJSONObject("error")?.let {
      NodexTileState.reportError(context, it.optString("message"))
    }
  }
}

/** 系统授权撤销后仍能从磁贴重新授权。系统旋转/恢复授权页时等待原请求的结果。 */
class NodexTilePermissionActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState != null) return
    val status = NodexTileState.status()
    if (intent.action == WIDGET_DISCONNECT) {
      if (status.running && !status.busy) disconnectFromSystemSurface(this)
      finish()
      return
    }
    if (status.running || status.busy) {
      finish()
      return
    }
    val permission = VpnService.prepare(this)
    if (permission == null) connectAndFinish() else startActivityForResult(permission, VPN_REQUEST)
  }

  @Deprecated("使用 Activity 的授权结果回调，兼容 Android 7")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != VPN_REQUEST) return
    if (resultCode == RESULT_OK && VpnService.prepare(this) == null) connectAndFinish()
    else {
      NodexTileState.reportError(this, "未授予 VPN 权限，点按开关可重新授权")
      finish()
    }
  }

  private fun connectAndFinish() {
    NodexVpnService.connectFromTile(this)
    finish()
  }

  companion object { private const val VPN_REQUEST = 1 }
}
