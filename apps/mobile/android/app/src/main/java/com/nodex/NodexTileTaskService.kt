package com.nodex

import android.content.Intent
import android.os.Handler
import android.os.Looper
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/** 已取得前台资格的 VPN 服务启动此任务。复用首页的订阅、覆写和选中节点，无需创建 React 页面。 */
class NodexTileTaskService : HeadlessJsTaskService() {
  private val main = Handler(Looper.getMainLooper())
  private val timeouts = mutableMapOf<String, Runnable>()

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val mode = intent?.getStringExtra("widgetMode")
    if (mode != null) {
      if (mode in NodexWidgets.modes && NodexTileState.status().running) {
        try {
          val args = Arguments.createMap().apply { putString("mode", mode) }
          startTask(HeadlessJsTaskConfig("NodexWidgetMode", args, 30_000, true))
          return START_NOT_STICKY
        } catch (_: Exception) { NodexTileState.reportError(this, "未能切换出站模式，请重试") }
      }
      stopSelfResult(startId)
      return START_NOT_STICKY
    }
    val id = intent?.getStringExtra("requestId")
    if (id == null) { stopSelf(startId); return START_NOT_STICKY }
    // JS 冷启动额外设置看门狗；任务完成后不会因进程回收而重新执行一次连接操作。
    val timeout = Runnable {
      if (NodexTileState.timeout(this, id) || !NodexTileState.isCurrent(id)) {
        NodexVpnService.finishTileTask(id)
        stopSelfResult(startId)
      }
    }
    timeouts[id] = timeout
    main.postDelayed(timeout, 90_000)
    try {
      NodexTileState.requireCurrent(id)
      val args = Arguments.createMap().apply { putString("requestId", id) }
      startTask(HeadlessJsTaskConfig("NodexConnectVpn", args, 0, true))
    } catch (error: Exception) {
      NodexTileState.reportStartError(this, id, "连接服务未能启动，请重试")
      NodexVpnService.finishTileTask(id)
      stopSelfResult(startId)
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    timeouts.forEach { (id, timeout) ->
      main.removeCallbacks(timeout)
      NodexVpnService.finishTileTask(id)
    }
    timeouts.clear()
    super.onDestroy()
  }
}
