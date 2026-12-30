package com.nodex

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.widget.RemoteViews
import androidx.core.content.ContextCompat
import io.nodex.core.mobile.Mobile
import org.json.JSONObject
import java.util.Locale

abstract class NodexWidgetProvider : AppWidgetProvider() {
  override fun onReceive(context: Context, intent: Intent) {
    if (!NodexWidgets.perform(intent.action)) super.onReceive(context, intent)
  }

  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    NodexWidgets.refreshInstances()
    NodexVpnService.refreshTileConnection()
  }

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    NodexWidgets.refreshInstances()
  }

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, newOptions: Bundle) {
    NodexWidgets.refreshInstances()
  }
}

class NodexSmallWidget : NodexWidgetProvider()
class NodexMediumWidget : NodexWidgetProvider()

/** 连接状态来自 VPN 服务。组件仅持久化显示名称，进程重建后重新读取连接状态。 */
internal object NodexWidgets {
  private const val SAMPLE_INTERVAL_MS = 2_500L
  private const val CONNECT = "com.nodex.widget.CONNECT"
  private const val REFRESH = "com.nodex.widget.REFRESH"
  private const val MODE_PREFIX = "com.nodex.widget.MODE."
  internal val modes = listOf("rule", "global", "direct")
  private const val PREFS = "nodex-widget-labels"
  private val labelSeparators = Regex("[\\p{Cc}\\p{Zl}\\p{Zp}]+")
  private val main = Handler(Looper.getMainLooper())
  private val tick = Runnable { sample() }

  private lateinit var app: Context
  private lateinit var manager: AppWidgetManager
  private lateinit var power: PowerManager
  private var smallIds = IntArray(0)
  private var mediumIds = IntArray(0)
  private var watchingScreen = false
  private var sampling = false
  private var revision = 0L
  private var connected = false
  private var labels = Labels()
  private var reading: Reading? = null
  private var rendered: Frame? = null

  private data class Labels(
    val node: String = "", val profile: String = "", val group: String = "", val mode: String = "",
    val upload: String = "—", val download: String = "—", val remaining: String = "—",
    val profileId: String = "",
  )
  private data class Reading(val upload: Long, val download: Long, val mode: String, val node: String)
  private data class Frame(val status: NodexTileState.Status, val labels: Labels, val reading: Reading?)

  private val screenEvents = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action == Intent.ACTION_SCREEN_ON) {
        NodexVpnService.refreshTileConnection()
        scheduleSample(0)
      } else {
        ++revision
        main.removeCallbacks(tick)
      }
    }
  }

  fun initialize(context: Context) {
    app = context.applicationContext
    manager = AppWidgetManager.getInstance(app)
    power = app.getSystemService(PowerManager::class.java)
    val preferences = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    labels = Labels(
      preferences.getString("selectedNode", "").orEmpty(),
      preferences.getString("profileName", "").orEmpty(),
      preferences.getString("group", "").orEmpty(),
      preferences.getString("mode", "").orEmpty(),
      preferences.getString("upload", "—") ?: "—",
      preferences.getString("download", "—") ?: "—",
      preferences.getString("remaining", "—") ?: "—",
      preferences.getString("profileId", "").orEmpty(),
    )
    NodexTileState.addListener(::connectionChanged)
    refreshInstances()
  }

  fun refreshInstances() {
    smallIds = manager.getAppWidgetIds(ComponentName(app, NodexSmallWidget::class.java))
    mediumIds = manager.getAppWidgetIds(ComponentName(app, NodexMediumWidget::class.java))
    if (hasInstances() && !watchingScreen) {
      val filter = IntentFilter(Intent.ACTION_SCREEN_ON).apply { addAction(Intent.ACTION_SCREEN_OFF) }
      if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(screenEvents, filter, Context.RECEIVER_NOT_EXPORTED)
      else app.registerReceiver(screenEvents, filter)
      watchingScreen = true
    } else if (!hasInstances() && watchingScreen) {
      app.unregisterReceiver(screenEvents)
      watchingScreen = false
      ++revision
      main.removeCallbacks(tick)
      reading = null
    }
    rendered = null
    connectionChanged()
    scheduleSample(0)
  }

  /** 由应用在选中订阅、节点或分组变化时通知；订阅内容与凭据不进入桌面组件。 */
  fun saveLabels(context: Context, payload: JSONObject) {
    val group = (payload.opt("group") as? String)?.takeIf { it.length <= 512 && it.toByteArray(Charsets.UTF_8).size <= 512 }.orEmpty()
    val mode = mode(payload.opt("mode"))
    val quota = payload.optJSONObject("quota")
    fun amount(key: String) = label(quota?.opt(key)).take(32).ifEmpty { "—" }
    val next = Labels(label(payload.opt("nodeName")), label(payload.opt("profileName")), group, mode,
      amount("upload"), amount("download"), amount("remaining"), label(payload.opt("profileId")))
    main.post {
      if (labels == next) return@post
      context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
        .putString("selectedNode", next.node).putString("profileName", next.profile).putString("profileId", next.profileId)
        .putString("group", next.group).putString("mode", next.mode)
        .putString("upload", next.upload).putString("download", next.download).putString("remaining", next.remaining).apply()
      val routeChanged = labels.node != next.node || labels.group != next.group || labels.profileId != next.profileId
      labels = next
      if (routeChanged) {
        ++revision
        reading = reading?.copy(node = "")
      }
      render()
      scheduleSample(0)
    }
  }

  private fun label(raw: Any?): String = (raw as? String).orEmpty().replace(labelSeparators, " ").trim().take(160)

  private fun mode(raw: Any?): String = if (raw == "rule" || raw == "global" || raw == "direct") raw as String else ""

  private fun hasInstances() = smallIds.isNotEmpty() || mediumIds.isNotEmpty()

  /** 手动刷新只向正在运行的 VPN 查询状态和速率，不唤醒 React 或发起订阅请求。 */
  fun requestSample() {
    main.post {
      NodexVpnService.refreshTileConnection()
      rendered = null
      connectionChanged()
      scheduleSample(0)
    }
  }

  fun perform(action: String?): Boolean {
    val status = NodexTileState.status()
    when {
      action == REFRESH -> requestSample()
      action == WIDGET_DISCONNECT -> { if (status.running && !status.busy) disconnectFromSystemSurface(app) }
      action == CONNECT -> if (!status.running && !status.busy) {
        if (VpnService.prepare(app) == null) NodexVpnService.connectFromTile(app)
        else {
          NodexTileState.reportError(app, "请再次点击连接，允许 Nodex 添加 VPN 配置")
          requestSample()
        }
      }
      action?.startsWith(MODE_PREFIX) == true -> {
        val mode = action.removePrefix(MODE_PREFIX)
        if (status.running && !status.busy && mode in modes) {
          try {
            app.startService(Intent(app, NodexTileTaskService::class.java).putExtra("widgetMode", mode))
          } catch (_: IllegalStateException) { NodexTileState.reportError(app, "系统未能启动模式切换，请重试") }
        }
      }
      else -> return false
    }
    return true
  }

  private fun connectionChanged() {
    val running = NodexTileState.status().running
    if (running != connected) {
      connected = running
      ++revision
      reading = null
      scheduleSample(0)
    }
    render()
  }

  private fun sampleAllowed() = hasInstances() && NodexTileState.status().running && power.isInteractive

  private fun scheduleSample(delayMs: Long) {
    main.removeCallbacks(tick)
    if (sampleAllowed() && !sampling) main.postDelayed(tick, delayMs)
  }

  private fun sample() {
    if (sampling || !sampleAllowed()) return
    sampling = true
    val current = revision
    val group = labels.group
    NodexRuntime.observationWorker.execute {
      val value = runCatching {
        val args = JSONObject().apply { if (group.isNotEmpty()) put("group", group) }
        val data = NodexRuntime.requireOk(Mobile.invoke("core.widgetSnapshot", args.toString()))
        if (data.optBoolean("running")) Reading(
          data.optLong("up").coerceAtLeast(0L), data.optLong("down").coerceAtLeast(0L),
          mode(data.opt("mode")), label(data.opt("selectedNode")),
        ) else null
      }.getOrNull()
      main.post {
        sampling = false
        if (revision == current && sampleAllowed() && reading != value) {
          reading = value
          render()
        }
        scheduleSample(if (revision == current) SAMPLE_INTERVAL_MS else 0)
      }
    }
  }

  private fun render() {
    if (!hasInstances()) return
    val frame = Frame(NodexTileState.status(), labels, reading)
    if (frame == rendered) return
    rendered = frame
    if (smallIds.isNotEmpty()) manager.updateAppWidget(smallIds, views(frame, false))
    if (mediumIds.isNotEmpty()) manager.updateAppWidget(mediumIds, views(frame, true))
  }

  private fun views(frame: Frame, medium: Boolean): RemoteViews {
    val views = RemoteViews(app.packageName, if (medium) R.layout.nodex_widget_medium else R.layout.nodex_widget_small)
    val (status, names, rate) = frame
    val state = when {
      status.busy -> if (status.running) R.string.widget_working else R.string.widget_connecting
      status.running -> R.string.widget_connected
      status.error.isNotEmpty() -> R.string.widget_failure
      else -> R.string.widget_disconnected
    }
    views.setTextViewText(R.id.widget_state, app.getString(state))
    views.setTextColor(R.id.widget_state, ContextCompat.getColor(app, if (status.running) R.color.nodex_widget_active else R.color.nodex_widget_secondary))
    views.setImageViewResource(R.id.widget_power, when {
      status.busy -> R.drawable.nodex_widget_power_busy
      status.running -> R.drawable.nodex_widget_power_on
      else -> R.drawable.nodex_widget_power_off
    })
    views.setContentDescription(R.id.widget_power, app.getString(when {
      status.busy -> state
      status.running -> R.string.shortcut_disconnect
      else -> R.string.shortcut_connect
    }))
    val detail = if (status.error.isBlank()) app.getString(state) else "${app.getString(state)}，${status.error}"
    views.setContentDescription(R.id.widget_state, detail)
    views.setOnClickPendingIntent(R.id.widget_power, if (status.busy) null else toggleIntent(status.running))
    views.setOnClickPendingIntent(R.id.widget_refresh, actionIntent(REFRESH))
    // 模式只决定下方按钮的选中态，标题始终取当前策略组的节点。
    val selected = rate?.node.orEmpty().ifBlank { names.node }
    views.setTextViewText(R.id.widget_node, selected.ifBlank { app.getString(R.string.widget_no_node) })
    val up = if (status.running) rate?.let { speed(it.upload) } ?: "—" else speed(0L)
    val down = if (status.running) rate?.let { speed(it.download) } ?: "—" else speed(0L)
    views.setTextViewText(R.id.widget_up, app.getString(R.string.widget_upload_rate, up))
    views.setTextViewText(R.id.widget_down, app.getString(R.string.widget_download_rate, down))
    views.setContentDescription(R.id.widget_up, app.getString(R.string.widget_upload_label, up))
    views.setContentDescription(R.id.widget_down, app.getString(R.string.widget_download_label, down))
    views.setTextViewText(R.id.widget_amount_up, if (medium) names.upload else app.getString(R.string.widget_quota_up_compact, names.upload))
    views.setTextViewText(R.id.widget_amount_down, if (medium) names.download else app.getString(R.string.widget_quota_down_compact, names.download))
    views.setTextViewText(R.id.widget_remaining, if (medium) names.remaining else app.getString(R.string.widget_quota_remaining_compact, names.remaining))
    val current = rate?.mode.orEmpty().ifBlank { names.mode }
    val enabled = status.running && !status.busy
    val titles = listOf(R.string.widget_rule, R.string.widget_global, R.string.widget_direct)
    if (medium) {
      views.setTextViewText(R.id.widget_profile, names.profile.ifBlank { app.getString(R.string.widget_no_profile) })
      val controls = listOf(R.id.widget_rule, R.id.widget_global, R.id.widget_direct)
      for ((index, mode) in modes.withIndex()) {
        val id = controls[index]
        val selected = current == mode
        views.setInt(id, "setBackgroundResource", if (selected) R.drawable.nodex_widget_mode_selected else 0)
        views.setTextColor(id, ContextCompat.getColor(app,
          if (selected && enabled) R.color.nodex_widget_active else R.color.nodex_widget_secondary))
        views.setBoolean(id, "setEnabled", enabled && !selected)
        views.setOnClickPendingIntent(id, if (enabled && !selected) actionIntent(MODE_PREFIX + mode) else null)
      }
    } else {
      val index = modes.indexOf(current).coerceAtLeast(0)
      val next = (index + 1) % modes.size
      views.setTextViewText(R.id.widget_mode, app.getString(titles[index]) + " ›")
      views.setContentDescription(R.id.widget_mode, app.getString(R.string.widget_switch_mode, app.getString(titles[next])))
      views.setBoolean(R.id.widget_mode, "setEnabled", enabled)
      views.setOnClickPendingIntent(R.id.widget_mode, if (enabled) actionIntent(MODE_PREFIX + modes[next]) else null)
    }
    return views
  }

  // 已授权的操作一律发给内部接收器。只有首次授权必须由启动器直接展示系统对话框。
  private fun toggleIntent(running: Boolean): PendingIntent {
    if (running) return actionIntent(WIDGET_DISCONNECT)
    if (VpnService.prepare(app) == null) return actionIntent(CONNECT)
    val intent = Intent(app, NodexTilePermissionActivity::class.java)
      .setAction(CONNECT)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(app, 0, intent, PendingIntent.FLAG_IMMUTABLE)
  }

  private fun actionIntent(action: String) = PendingIntent.getBroadcast(app, 0,
    Intent(app, NodexMediumWidget::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE)

  internal fun speed(bytes: Long): String {
    val units = arrayOf("B/s", "KB/s", "MB/s", "GB/s", "TB/s")
    var rate = bytes.coerceAtLeast(0L).toDouble()
    var unit = 0
    while (rate >= 1024 && unit < units.lastIndex) {
      rate /= 1024
      ++unit
    }
    val formatted = if (unit == 0 || rate >= 100) String.format(Locale.getDefault(), "%.0f", rate)
      else String.format(Locale.getDefault(), "%.1f", rate)
    return "$formatted ${units[unit]}"
  }
}
