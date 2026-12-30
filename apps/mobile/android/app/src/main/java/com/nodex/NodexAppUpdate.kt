package com.nodex

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import androidx.core.content.IntentCompat
import com.facebook.react.bridge.Promise
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/** 仅向系统提交已通过校验的同包名更新。 */
internal object NodexAppUpdate {
  const val RESULT_ACTION = "com.nodex.UPDATE_RESULT"
  private const val SESSION_ID = "com.nodex.UPDATE_SESSION"
  private val outcomes = ConcurrentHashMap<Int, Promise>()

  // 只在主线程使用。应用在后台时，等重新进入前台再处理系统要求的确认。
  private data class Confirmation(val sessionId: Int, val intent: Intent)
  private var foreground: Activity? = null
  private var confirmation: Confirmation? = null

  fun commit(context: Context, file: File, automatic: Boolean, outcome: Promise) {
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
      setAppPackageName(context.packageName)
      setSize(file.length())
      // Android 12 起可区分免确认的自动更新与用户主动发起的安装。
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        setRequireUserAction(
          if (automatic) PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED
          else PackageInstaller.SessionParams.USER_ACTION_REQUIRED
        )
      }
    }
    val id = try {
      installer.createSession(params)
    } catch (_: Exception) {
      throw BridgeFailure("UPDATE_INSTALL_FAILED", "无法创建 Android 更新安装会话")
    }
    try {
      installer.openSession(id).use { session ->
        session.openWrite("base.apk", 0, file.length()).use { output ->
          file.inputStream().use { input -> input.copyTo(output) }
          session.fsync(output)
        }
        // 系统需要写入状态字段。使用显式的私有接收器，不暴露可被其他应用调用的组件。
        val result = Intent(context, NodexUpdateResultReceiver::class.java).setAction(RESULT_ACTION)
          .putExtra(SESSION_ID, id)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
          (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        val callback = PendingIntent.getBroadcast(context, id, result, flags)
        outcomes[id] = outcome
        session.commit(callback.intentSender)
      }
    } catch (_: Exception) {
      outcomes.remove(id)
      runCatching { installer.abandonSession(id) }
      throw BridgeFailure("UPDATE_INSTALL_FAILED", "无法向 Android 提交更新安装")
    }
  }

  fun resume(activity: Activity) {
    foreground = activity
    showConfirmation()
  }

  fun pause(activity: Activity) {
    if (foreground === activity) foreground = null
  }

  fun receive(context: Context, result: Intent) {
    val id = result.getIntExtra(SESSION_ID, -1)
    if (id < 0) return
    when (result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
      PackageInstaller.STATUS_PENDING_USER_ACTION -> {
        // 系统要求确认覆盖安装时复用已验签的安装会话。
        // 前台直接显示确认框，后台回调则等 Activity 恢复后处理。
        val intent = runCatching { IntentCompat.getParcelableExtra(result, Intent.EXTRA_INTENT, Intent::class.java) }.getOrNull()
        if (intent == null) {
          failConfirmation(context, id, BridgeFailure("UPDATE_INSTALL_FAILED", "Android 未提供安装确认界面"))
        } else {
          confirmation = Confirmation(id, intent)
          showConfirmation()
        }
      }
      PackageInstaller.STATUS_SUCCESS -> finish(id)
      PackageInstaller.STATUS_FAILURE_ABORTED -> finish(id, BridgeFailure("UPDATE_INSTALL_CANCELLED", "更新安装已取消"))
      else -> finish(id, BridgeFailure("UPDATE_INSTALL_FAILED", "Android 未能完成更新安装"))
    }
  }

  private fun showConfirmation() {
    val activity = foreground ?: return
    val pending = confirmation ?: return
    confirmation = null
    runCatching { activity.startActivity(pending.intent) }
      .onFailure {
        Log.w("NodexAppUpdate", "无法打开 Android 更新确认界面", it)
        failConfirmation(activity, pending.sessionId, BridgeFailure("UPDATE_INSTALL_FAILED", "无法打开 Android 更新确认界面"))
      }
  }

  private fun failConfirmation(context: Context, id: Int, error: BridgeFailure) {
    // 清掉尚未完成的安装会话，再报告可以重试的本地错误。
    runCatching { context.packageManager.packageInstaller.abandonSession(id) }
    finish(id, error)
  }

  private fun finish(id: Int, error: BridgeFailure? = null) {
    if (confirmation?.sessionId == id) confirmation = null
    val outcome = outcomes.remove(id) ?: return
    val reply = if (error == null) NodexRuntime.success(JSONObject().put("started", true)) else NodexRuntime.failure(error)
    outcome.resolve(reply)
  }
}

/** 只有 Android 认为必须征得许可时才打开安装确认。 */
class NodexUpdateResultReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == NodexAppUpdate.RESULT_ACTION) NodexAppUpdate.receive(context, intent)
  }
}
