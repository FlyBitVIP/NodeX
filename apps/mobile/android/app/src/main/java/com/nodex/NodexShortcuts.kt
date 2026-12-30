package com.nodex

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.UUID

/** 桌面操作只经过内部入口，公开的订阅链接不能提交连接命令。 */
internal object NodexShortcuts {
  private const val ACTION_PREFIX = "com.nodex.shortcut."
  const val EVENT = "NodexMobileShortcutRequested"
  private const val MAX_PENDING = 8
  private const val EXPIRY_MS = 60_000L
  private val allowedActions = setOf("scan", "connect", "disconnect", "more", "nodes", "profiles", "home")
  private val main = Handler(Looper.getMainLooper())
  private val listeners = mutableSetOf<() -> Unit>()
  private val pending = ArrayDeque<Request>()

  private data class Request(val action: String, val id: String, val createdAt: Long)

  fun intent(context: Context, action: String): Intent =
    Intent(context, NodexShortcutActivity::class.java).setAction(ACTION_PREFIX + action)

  /** 主线程发信号，桥随后在独立队列中只领走一次。尚未挂载 React 时保留冷启动请求。 */
  @Synchronized
  fun offer(intent: Intent): Boolean {
    val name = intent.action ?: return false
    if (!name.startsWith(ACTION_PREFIX)) return false
    val action = name.removePrefix(ACTION_PREFIX)
    if (action !in allowedActions) return false
    val now = SystemClock.elapsedRealtime()
    discardExpired(now)
    if (pending.size == MAX_PENDING) pending.removeFirst()
    pending.addLast(Request(action, UUID.randomUUID().toString(), now))
    main.post { listeners.toList().forEach { it() } }
    return true
  }

  @Synchronized
  fun take(): JSONObject? {
    discardExpired(SystemClock.elapsedRealtime())
    return pending.removeFirstOrNull()?.let { JSONObject().put("action", it.action).put("id", it.id) }
  }

  private fun discardExpired(now: Long) {
    while (pending.firstOrNull()?.let { now - it.createdAt >= EXPIRY_MS } == true) pending.removeFirst()
  }

  fun addListener(listener: () -> Unit) { main.post { listeners.add(listener) } }
  fun removeListener(listener: () -> Unit) { main.post { listeners.remove(listener) } }
}

/** 使用独立任务接住系统附加的清栈标记，再恢复已有的应用界面。 */
class NodexShortcutActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState == null && NodexShortcuts.offer(intent)) {
      startActivity(Intent(this, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
    }
    finish()
  }
}

class NodexShortcutEvents(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val notify: () -> Unit = {
    if (context.hasActiveReactInstance()) context
      .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit(NodexShortcuts.EVENT, null)
  }

  override fun getName() = "NodexShortcutEvents"
  override fun initialize() {
    super.initialize()
    NodexShortcuts.addListener(notify)
  }
  override fun invalidate() {
    NodexShortcuts.removeListener(notify)
    super.invalidate()
  }

  @Suppress("UNUSED_PARAMETER")
  @ReactMethod fun addListener(eventName: String) {}
  @Suppress("UNUSED_PARAMETER")
  @ReactMethod fun removeListeners(count: Int) {}
}
