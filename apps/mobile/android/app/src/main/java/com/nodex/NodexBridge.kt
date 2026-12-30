package com.nodex

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Debug
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

/** 桥接请求和 NativeReply 响应均使用 JSON 字符串。 */
class NodexBridge(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val store = SecureStore(context)
  private data class PendingVpn(val action: String, val payload: JSONObject, val promise: Promise)
  private var pendingVpn: PendingVpn? = null
  private var pendingNotification: PendingVpn? = null
  private var notificationPrompted = false
  private data class PendingFile(val promise: Promise, val background: Boolean)
  private var pendingFile: PendingFile? = null
  private data class PendingBackup(val promise: Promise, val exportBytes: ByteArray?)
  private var pendingBackup: PendingBackup? = null
  private var pendingScan: Promise? = null
  private data class PendingCertificate(val promise: Promise, val publicCertificate: ByteArray)
  private var pendingCertificate: PendingCertificate? = null
  // 仅这些命令可直接交给内核。改变 VPN 生命周期或需要系统授权的操作由宿主单独处理。
  private val allowedCoreMethods = setOf(
    "core.snapshot", "core.validate", "core.delay", "core.previewDelay", "core.nodeDiagnosis",
    "core.diagnosisProgress", "core.egress", "core.subscriptionDownload", "core.services", "core.systemProxy",
    "core.connectionPage", "core.closeConnection",
    "core.rules.get", "core.rules.trace", "core.rules.script", "core.rules.scriptSyntax",
    "logs.get", "logs.clear", "records.get", "diagnostics.get",
    "updates.check", "updates.download", "updates.progress",
    "settings.get", "resources.list", "resources.update", "resources.prepareRule",
    "resources.ruleStatus", "resources.ruleContents",
    "dns.query", "dns.records", "dns.clear",
    "startup.get", "startup.set", "traffic.get", "traffic.clear", "traffic.retention",
  )

  private val activityListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, intent: Intent?) {
      when (requestCode) {
        QR_REQUEST -> {
          val request = pendingScan ?: return
          pendingScan = null
          val text = ScanContract().parseResult(resultCode, intent).contents
          val result = if (resultCode == Activity.RESULT_OK && !text.isNullOrBlank()) JSONObject().put("text", text)
            else JSONObject().put("cancelled", true)
          request.resolve(NodexRuntime.success(result))
        }
        VPN_REQUEST -> {
          val pending = pendingVpn ?: return
          pendingVpn = null
          if (resultCode != Activity.RESULT_OK) pending.promise.resolve(NodexRuntime.failure(BridgeFailure("VPN_PERMISSION_DENIED", "用户未授予 VPN 权限，未启动连接")))
          else NodexVpnService.submit(context, pending.action, pending.payload) { pending.promise.resolve(it) }
        }
        FILE_REQUEST -> {
          val request = pendingFile ?: return
          completeFile(request, intent?.data?.takeIf { resultCode == Activity.RESULT_OK })
        }
        BACKUP_REQUEST -> {
          val request = pendingBackup ?: return
          pendingBackup = null
          if (resultCode != Activity.RESULT_OK) {
            request.promise.resolve(NodexRuntime.success(JSONObject().put("cancelled", true)))
          } else NodexRuntime.worker.execute {
            try {
              val uri = intent?.data
              if (uri?.scheme != "content") throw BridgeFailure("BACKUP_FILE_ERROR", "系统未返回可访问的配置备份文件")
              val result = if (request.exportBytes == null) {
                JSONObject().put("content", readUTF8(uri, MAX_BACKUP_BYTES))
              } else {
                context.contentResolver.openOutputStream(uri, "wt")?.use { it.write(request.exportBytes) }
                  ?: throw BridgeFailure("BACKUP_FILE_ERROR", "无法写入配置备份文件")
                JSONObject().put("saved", true)
              }
              request.promise.resolve(NodexRuntime.success(result))
            } catch (error: Exception) {
              val message = error as? BridgeFailure ?: BridgeFailure("BACKUP_FILE_ERROR", "无法读写选中的配置备份文件")
              request.promise.resolve(NodexRuntime.failure(message))
            }
          }
        }
        MITM_EXPORT_REQUEST -> {
          val request = pendingCertificate ?: return
          pendingCertificate = null
          if (resultCode != Activity.RESULT_OK) {
            request.promise.resolve(NodexRuntime.success(JSONObject().put("exported", false)))
          } else NodexRuntime.worker.execute {
            try {
              val uri = intent?.data
              if (uri?.scheme != "content") throw BridgeFailure("MITM_EXPORT", "系统未返回可以写入的证书文件")
              try {
                context.contentResolver.openOutputStream(uri, "wt")?.use { it.write(request.publicCertificate) }
                  ?: throw IllegalStateException("文档提供程序未打开目标文件")
              } catch (_: Exception) {
                throw BridgeFailure("MITM_EXPORT", "无法写入选中的证书文件")
              }
              request.promise.resolve(NodexRuntime.success(JSONObject().put("exported", true)))
            } catch (error: Throwable) {request.promise.resolve(NodexRuntime.failure(error))}
          }
        }
      }
    }
  }

  init {context.addActivityEventListener(activityListener)}
  override fun getName(): String = "NodexBridge"

  @ReactMethod fun invoke(method: String, payloadJSON: String, promise: Promise) {
    if (payloadJSON.length > requestLimit(method)) {
      promise.resolve(NodexRuntime.failure(BridgeFailure("REQUEST_TOO_LARGE", "原生请求超过大小限制"))); return
    }
    if (method == "storage.set" || method == "storage.recover") {
      // 包含多份订阅的大型 JSON 在写入线程解析，避免阻塞 RN 桥接队列。
      // SecureStore 在锁内执行原子写入、恢复和字节数校验。
      NodexRuntime.worker.dispatch(promise) {
        try {
          val payload = JSONObject(payloadJSON)
          val key = payload.getString("key")
          val value = payload.get("value")
          val result = if (method == "storage.recover") JSONObject().put("backupPath", store.recover(key, value))
          else {
            store.set(key, value)
            JSONObject().put("saved", true)
          }
          promise.resolve(NodexRuntime.success(result))
        } catch (_: org.json.JSONException) {
          promise.resolve(NodexRuntime.failure(BridgeFailure("INVALID_REQUEST", "存储请求必须包含有效的键和值")))
        } catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
      }
      return
    }
    val payload = try {JSONObject(payloadJSON)} catch (_: Exception) {
      promise.resolve(NodexRuntime.failure(BridgeFailure("INVALID_REQUEST", "请求必须是 JSON 对象"))); return
    }
    when (method) {
      "files.pick" -> pickFile(promise, kind = payload.optString("kind"), name = payload.optString("draftName"))
      "configBackup.importFile" -> pickBackup(promise, null)
      "configBackup.exportFile" -> NodexRuntime.worker.execute {
        val content = (payload.opt("content") as? String)?.toByteArray(Charsets.UTF_8)
        if (content == null || content.isEmpty() || content.size > MAX_BACKUP_BYTES) {
          promise.resolve(NodexRuntime.failure(BridgeFailure("BACKUP_SIZE", "配置备份必须是大小不超过 16 MiB 的 UTF-8 文本")))
        } else pickBackup(promise, content)
      }
      "profiles.scanQr" -> scanSubscription(promise)
      "appearance.background.pick" -> pickFile(promise, background = true)
      "core.start" -> if (payload.optString("refreshRevision").isNotEmpty()) {
        // 活动连接刷新订阅时沿用已授权的 VPN 会话。
        NodexVpnService.submit(context, "start", payload) { promise.resolve(it) }
      } else prepareVpn("start", payload, promise)
      "core.tun" -> {
        if (!payload.has("enabled") || payload.opt("enabled") !is Boolean) promise.resolve(NodexRuntime.failure(BridgeFailure("INVALID_REQUEST", "缺少有效 enabled 开关")))
        else if (payload.optBoolean("enabled")) prepareVpn("attachTun", payload, promise)
        else NodexVpnService.submit(context, "detachTun", payload) { promise.resolve(it) }
      }
      "core.stop" -> NodexVpnService.submit(context, "stop", payload) { promise.resolve(it) }
      "core.select", "core.mode", "core.lan", "core.rules.set", "settings.set", "settings.sync" ->
        NodexVpnService.mutateCore(context, method, payloadJSON) { promise.resolve(it) }
      "appAccess.save" -> NodexVpnService.saveAppAccess(context, payload) {promise.resolve(it)}
      "platform.openUrl" -> UiThreadUtil.runOnUiThread {
        try {
          openUrl(payload.getString("url"), payload.opt("allowHttp") == true)
          promise.resolve(NodexRuntime.success(JSONObject().put("opened", true)))
        }
        catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
      }
      else -> workerFor(method, payload).dispatch(promise) {
        try {
          // 安装和证书导出会自行完成 Promise，不能在启动操作后提前返回成功。
          when (method) {
            "updates.install" -> installUpdate(payload.optBoolean("automatic"), promise)
            "mitm.export" -> exportMitmCertificate(promise)
            else -> promise.resolve(backgroundReply(method, payloadJSON, payload))
          }
        } catch (error: Throwable) {
          promise.resolve(NodexRuntime.failure(error))
        }
      }
    }
  }

  // 轮询与测速分开排队，避免大量探测占满工作线程时，界面无法读取进度或接收快捷操作。
  private fun workerFor(method: String, payload: JSONObject): Executor = when (method) {
    "core.snapshot", "links.poll", "mobileShortcuts.take", "mobileShortcuts.widgets",
    "updates.progress" -> NodexRuntime.observationWorker
    "core.delay" -> NodexRuntime.delayWorker
    // 释放批次不发起探测。测速队列已满时仍应及时回收配置。
    "core.previewDelay" -> if (payload.optString("batchAction") == "release") NodexRuntime.worker else NodexRuntime.delayWorker
    else -> NodexRuntime.worker
  }

  private fun backgroundReply(method: String, payloadJSON: String, payload: JSONObject): String = when (method) {
    "storage.get" -> NodexRuntime.success(JSONObject().put("value", store.get(payload.getString("key")) ?: JSONObject.NULL))
    // 迁移只读取固定的旧设置文件；此分支不经过 Go 初始化或调用。
    "settings.legacy.get" -> NodexRuntime.success(readLegacySettings())
    "appAccess.list" -> NodexRuntime.success(NodexAppAccess.catalog(context))
    "appAccess.load" -> NodexRuntime.success(NodexAppAccess.read(context).toJson())
    "links.poll" -> NodexRuntime.success(PendingLinks.poll())
    "mobileShortcuts.take" -> NodexRuntime.success(NodexShortcuts.take())
    "mobileShortcuts.widgets" -> {
      NodexWidgets.saveLabels(context, payload)
      NodexRuntime.success()
    }
    "controlTile.failure" -> {
      NodexTileState.reportStartError(context, payload.getString("requestId"), payload.optString("message"))
      NodexRuntime.success()
    }
    "mobileWidget.refresh" -> {
      NodexWidgets.requestSample()
      NodexRuntime.success()
    }
    "mobileWidget.failure" -> {
      NodexTileState.reportError(context, payload.optString("message"))
      NodexRuntime.success()
    }
    "controlTile.finish" -> {
      NodexVpnService.finishTileTask(payload.getString("requestId"))
      NodexRuntime.success()
    }
    "appearance.background.prune" -> {
      BackgroundImages(context).prune(payload.getString("uri"))
      NodexRuntime.success(JSONObject())
    }
    "configBackup.readBackground" -> NodexRuntime.success(BackgroundImages(context).backup(payload.getString("uri")))
    "configBackup.writeBackground" -> restoreBackground(payload)
    in NodexMitm.methods -> NodexMitm.invoke(context, method, payload)
    in allowedCoreMethods -> coreReply(method, payloadJSON, payload)
    else -> NodexRuntime.failure(BridgeFailure("UNKNOWN_METHOD", "当前 Android 宿主不支持此操作"))
  }

  private fun coreReply(method: String, payloadJSON: String, payload: JSONObject): String {
    val raw = NodexRuntime.invoke(context, method, payloadJSON, payload)
    val reply = when (method) {
      "core.snapshot" -> JSONObject(NodexVpnService.publicSnapshot(raw))
      "diagnostics.get" -> JSONObject(raw)
      else -> return raw
    }
    if (reply.optBoolean("ok")) {
      reply.optJSONObject("data")?.let { data ->
        // Go 和 RN 同进程，使用整个宿主的 PSS，统一将 KiB 转为字节。
        data.put("applicationMemory", Debug.getPss().toLong() * 1024)
        if (method == "diagnostics.get") data.put("androidApi", Build.VERSION.SDK_INT)
      }
    }
    return reply.toString()
  }

  private fun restoreBackground(payload: JSONObject): String {
    val encoded = payload.getString("base64")
    val extension = payload.getString("extension")
    // 解码前限制输入长度，解码后再核对实际字节数和规范编码，避免接受宽松解码的异常输入。
    if (encoded.isEmpty() || encoded.length > 4 * ((MAX_BACKUP_IMAGE + 2) / 3) || extension !in setOf("png", "jpg", "webp")) {
      throw BridgeFailure("BACKGROUND_INVALID", "配置备份中的背景图片无效或超过大小限制")
    }
    val bytes = try {
      Base64.decode(encoded, Base64.NO_WRAP)
    } catch (_: IllegalArgumentException) {
      throw BridgeFailure("BACKGROUND_INVALID", "配置备份中的背景图片编码无效")
    }
    if (bytes.isEmpty() || bytes.size > MAX_BACKUP_IMAGE || Base64.encodeToString(bytes, Base64.NO_WRAP) != encoded) {
      throw BridgeFailure("BACKGROUND_INVALID", "配置备份中的背景图片无效或超过大小限制")
    }
    return NodexRuntime.success(BackgroundImages(context).saveStream(bytes.inputStream(), payload.optString("name", "背景图片")))
  }

  private fun Executor.dispatch(promise: Promise, action: Runnable) {
    try {
      execute(action)
    } catch (_: RejectedExecutionException) {
      // 任务被拒绝后不会进入工作线程，由提交线程结束对应的 JS Promise。
      promise.resolve(NodexRuntime.failure(BridgeFailure("RESOURCE_BUSY", "测速队列已满，请稍后重试")))
    }
  }

  private fun prepareVpn(action: String, payload: JSONObject, promise: Promise) {
    UiThreadUtil.runOnUiThread {
      try {
        if (pendingVpn != null || pendingNotification != null) throw BridgeFailure("VPN_PERMISSION_BUSY", "已有授权请求，请先完成系统对话框")
        if (payload.has("controlTileId")) {
          // 磁贴已负责 VPN 授权，后台 Activity 不申请可选的通知权限。
          NodexTileState.requireCurrent(payload.getString("controlTileId"))
          if (VpnService.prepare(context) != null) throw BridgeFailure("VPN_PERMISSION_REQUIRED", "VPN 权限已撤销，请再次点按系统开关授权")
          NodexVpnService.submit(context, action, payload) { promise.resolve(it) }
          return@runOnUiThread
        }
        // 串行申请通知和 VPN 权限，避免系统授权弹窗互相覆盖。
        if (Build.VERSION.SDK_INT >= 33 && !notificationPrompted && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
          notificationPrompted = true
          val activity = context.currentActivity
          if (activity is PermissionAwareActivity) {
            pendingNotification = PendingVpn(action, payload, promise)
            try {
              activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST, PermissionListener { code, _, _ ->
                if (code != NOTIFICATION_REQUEST) false else {
                  val next = pendingNotification
                  pendingNotification = null
                  // 通知权限独立于 VPN 授权，拒绝通知后系统仍可在任务管理器显示前台服务。
                  if (next != null) prepareVpn(next.action, next.payload, next.promise)
                  true
                }
              })
            } catch (error: Throwable) {pendingNotification = null; throw error}
            return@runOnUiThread
          }
        }
        val permission = VpnService.prepare(context)
        if (permission == null) NodexVpnService.submit(context, action, payload) { promise.resolve(it) }
        else {
          val activity = context.currentActivity ?: throw BridgeFailure("ACTIVITY_REQUIRED", "请打开 Nodex 窗口后授予 VPN 权限")
          pendingVpn = PendingVpn(action, payload, promise)
          try {activity.startActivityForResult(permission, VPN_REQUEST)} catch (error: Throwable) {pendingVpn = null; throw error}
        }
      } catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
    }
  }

  private fun completeFile(request: PendingFile, uri: Uri?) {
    if (pendingFile !== request) return
    pendingFile = null
    if (uri == null) request.promise.resolve(NodexRuntime.success(JSONObject().put("cancelled", true)))
    else NodexRuntime.worker.dispatch(request.promise) {
      try {
        val result = if (request.background) BackgroundImages(context).save(uri) else readSelectedFile(uri)
        request.promise.resolve(NodexRuntime.success(result))
      } catch (error: Throwable) {request.promise.resolve(NodexRuntime.failure(error))}
    }
  }

  private fun pickFile(promise: Promise, background: Boolean = false, kind: String = "", name: String = "") {
    UiThreadUtil.runOnUiThread {
      try {
        if (pendingFile != null || pendingBackup != null || pendingCertificate != null) throw BridgeFailure("FILE_PICKER_BUSY", "已有文件选择窗口")
        val activity = context.currentActivity as? MainActivity ?: throw BridgeFailure("ACTIVITY_REQUIRED", "请先打开 Nodex 窗口")
        val request = PendingFile(promise, background)
        pendingFile = request
        try {
          // 只有文件订阅对应可恢复的草稿，脚本与壁纸选择不进入订阅导入流程。
          when {
            kind == "resumeProfile" -> activity.profilePicker.resume { completeFile(request, it) }
            !background && kind != "script" -> activity.selectProfile(name) { completeFile(request, it) }
            else -> {
              val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(if (background) "image/*" else "*/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, if (background) arrayOf("image/jpeg", "image/png", "image/webp")
                  else arrayOf("text/*", "application/javascript", "application/x-javascript", "application/octet-stream"))
              activity.startActivityForResult(intent, FILE_REQUEST)
            }
          }
        } catch (error: Throwable) {pendingFile = null; throw error}
      } catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
    }
  }

  /** 读写均使用系统选择器返回的单个 URI，调用方不能指定设备文件路径。 */
  private fun pickBackup(promise: Promise, exportBytes: ByteArray?) {
    UiThreadUtil.runOnUiThread {
      try {
        if (pendingFile != null || pendingBackup != null || pendingCertificate != null) throw BridgeFailure("FILE_PICKER_BUSY", "已有文件选择窗口")
        val activity = context.currentActivity ?: throw BridgeFailure("ACTIVITY_REQUIRED", "请先打开 Nodex 窗口")
        val intent = if (exportBytes == null) Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*")
        else Intent(Intent.ACTION_CREATE_DOCUMENT).setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, "config.nodex")
        intent.addCategory(Intent.CATEGORY_OPENABLE)
        pendingBackup = PendingBackup(promise, exportBytes)
        try {activity.startActivityForResult(intent, BACKUP_REQUEST)} catch (error: Exception) {pendingBackup = null; throw error}
      } catch (error: Exception) {promise.resolve(NodexRuntime.failure(error))}
    }
  }

  /** 使用应用内相机解码，只接受 QR 码；网址校验与链接导入共用客户端逻辑。 */
  private fun scanSubscription(promise: Promise) {
    UiThreadUtil.runOnUiThread {
      try {
        if (pendingScan != null) throw BridgeFailure("SCANNER_BUSY", "已有扫码窗口")
        val activity = context.currentActivity ?: throw BridgeFailure("ACTIVITY_REQUIRED", "请先打开 Nodex 窗口")
        if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
          throw BridgeFailure("CAMERA_UNAVAILABLE", "当前设备没有可用摄像头")
        }
        val options = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
          .setPrompt("请将订阅或代理链接二维码对准取景框").setBeepEnabled(false).setBarcodeImageEnabled(false)
        pendingScan = promise
        try {activity.startActivityForResult(options.createScanIntent(activity), QR_REQUEST)}
        catch (error: Throwable) {pendingScan = null; throw error}
      } catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
    }
  }

  private fun readSelectedFile(uri: Uri): JSONObject {
    if (uri.scheme != "content") throw BridgeFailure("INVALID_FILE_URI", "仅允许读取用户在系统选择器中选中的文件")
    var name = "本地配置.yaml"
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) {
        val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
        if (sizeIndex >= 0 && !cursor.isNull(sizeIndex) && cursor.getLong(sizeIndex) > MAX_CONFIG_BYTES) throw BridgeFailure("FILE_TOO_LARGE", "配置文件超过 10MiB")
        val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (nameIndex >= 0) name = cursor.getString(nameIndex)?.take(200) ?: name
      }
    }
    return JSONObject().put("name", name).put("content", readUTF8(uri, MAX_CONFIG_BYTES))
  }

  private fun readUTF8(uri: Uri, limit: Int): String {
    return context.contentResolver.openInputStream(uri)?.use { readPickedText(it, limit) }
      ?: throw BridgeFailure("FILE_READ_FAILED", "无法读取选中的配置文件")
  }

  /** 交给 Android 的系统文档选择器，仅导出公共证书，安装和信任仍由用户在系统设置中完成。 */
  private fun exportMitmCertificate(promise: Promise) {
    val certificate = NodexMitm.exportCertificate(context)
    UiThreadUtil.runOnUiThread {
      try {
        if (pendingCertificate != null || pendingFile != null || pendingBackup != null) throw BridgeFailure("FILE_PICKER_BUSY", "已有文件选择窗口")
        val activity = context.currentActivity ?: throw BridgeFailure("ACTIVITY_REQUIRED", "请先打开 Nodex 窗口")
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
          .setType("application/x-x509-ca-cert").putExtra(Intent.EXTRA_TITLE, "Nodex-HTTPS-Debug-CA.crt")
        pendingCertificate = PendingCertificate(promise, certificate)
        try {activity.startActivityForResult(intent, MITM_EXPORT_REQUEST)}
        catch (error: Throwable) {pendingCertificate = null; throw error}
      } catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
    }
  }

  /** 仅供应用首次迁移旧偏好；不修改原文件，不接受调用者传入目录或文件名。 */
  private fun readLegacySettings(): JSONObject {
    val file = File(context.filesDir, "mihomo/core-settings.json")
    val bytes = try {
      val parent = file.parentFile!!
      if (!context.filesDir.canRead() || (parent.exists() && (!parent.isDirectory || !parent.canRead() || !parent.canExecute()))) {
        throw BridgeFailure("SETTINGS_LEGACY_READ_FAILED", "没有权限读取旧设置文件")
      }
      if (!file.exists()) return JSONObject().put("present", false)
      if (!file.isFile || !file.canRead()) throw BridgeFailure("SETTINGS_LEGACY_READ_FAILED", "旧设置文件无法读取")
      if (file.length() > MAX_LEGACY_SETTINGS_BYTES) throw BridgeFailure("SETTINGS_LEGACY_TOO_LARGE", "旧设置文件超过 256 KiB")
      val output = ByteArrayOutputStream()
      file.inputStream().use { input ->
        val buffer = ByteArray(16 * 1024)
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          if (output.size() + count > MAX_LEGACY_SETTINGS_BYTES) throw BridgeFailure("SETTINGS_LEGACY_TOO_LARGE", "旧设置文件超过 256 KiB")
          output.write(buffer, 0, count)
        }
      }
      output.toByteArray()
    } catch (error: BridgeFailure) {throw error}
    catch (_: Exception) {throw BridgeFailure("SETTINGS_LEGACY_READ_FAILED", "无法读取旧设置文件，请检查文件权限")}
    val content = try {
      Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
    } catch (_: Exception) {throw BridgeFailure("SETTINGS_LEGACY_ENCODING", "旧设置文件必须使用有效 UTF-8 编码")}
    val settings = try {
      val parser = JSONTokener(content)
      val value = parser.nextValue()
      if (value !is JSONObject || parser.nextClean() != '\u0000') throw IllegalArgumentException()
      value
    } catch (_: Exception) {throw BridgeFailure("SETTINGS_LEGACY_INVALID", "旧设置文件不是有效 JSON 对象")}
    return JSONObject().put("present", true).put("settings", settings)
  }

  private fun openUrl(value: String, allowHttp: Boolean = false) {
    val uri = try {URI(value)} catch (_: Exception) {throw BridgeFailure("INVALID_URL", "外部网址格式无效")}
    val local = uri.host in setOf("localhost", "127.0.0.1", "::1", "[::1]")
    val validScheme = uri.scheme == "https" || (uri.scheme == "http" && (allowHttp || local))
    if (uri.rawUserInfo != null || uri.host.isNullOrBlank() || !validScheme || value.length > 8192) {
      throw BridgeFailure("INVALID_URL", if (allowHttp) "仅允许打开 HTTP(S) 网站" else "仅允许打开 HTTPS 网站")
    }
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(value)).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {context.startActivity(intent)} catch (_: Exception) {throw BridgeFailure("BROWSER_UNAVAILABLE", "系统没有可用浏览器")}
  }

  private fun installUpdate(automatic: Boolean, promise: Promise) {
    // Go 重新检查签名清单和整包哈希，不接受来自 JS 的任意安装路径。
    val data = NodexRuntime.requireOk(NodexRuntime.invoke(context, "updates.prepareInstall"))
    if (!data.optBoolean("verified")) throw BridgeFailure("UPDATE_UNVERIFIED", "更新包尚未通过验证")
    val file = File(data.getString("path")).canonicalFile
    val directory = File(context.filesDir, "mihomo/updates").canonicalFile
    if (!file.path.startsWith(directory.path + File.separator) || !file.isFile || file.extension.lowercase() != "apk") throw BridgeFailure("INVALID_UPDATE_PATH", "更新包必须位于应用私有更新目录")
    NodexUpdatePackage.verify(context, file, data)
    if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
      if (automatic) throw BridgeFailure("INSTALL_PERMISSION_REQUIRED", "请允许 Nodex 安装官网更新")
      UiThreadUtil.runOnUiThread {
        try {
          val address = Uri.parse("package:${context.packageName}")
          context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, address).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
          promise.resolve(NodexRuntime.failure(BridgeFailure("INSTALL_PERMISSION_REQUIRED", "请允许 Nodex 安装官网更新，然后返回重新点击安装")))
        } catch (error: Throwable) {promise.resolve(NodexRuntime.failure(error))}
      }
      return
    }
    // 系统回传最终结果后再结束 Promise，让用户取消或安装失败时可以重试。
    NodexAppUpdate.commit(context, file, automatic, promise)
  }

  override fun invalidate() {
    context.removeActivityEventListener(activityListener)
    pendingVpn?.promise?.resolve(NodexRuntime.failure(BridgeFailure("UI_RELOADED", "界面已重载，请重新发起 VPN 授权")))
    pendingNotification?.promise?.resolve(NodexRuntime.failure(BridgeFailure("UI_RELOADED", "界面已重载，请重新发起连接")))
    pendingFile?.promise?.resolve(NodexRuntime.success(JSONObject().put("cancelled", true)))
    pendingBackup?.promise?.resolve(NodexRuntime.success(JSONObject().put("cancelled", true)))
    pendingBackup = null
    pendingScan?.resolve(NodexRuntime.success(JSONObject().put("cancelled", true)))
    pendingCertificate?.promise?.resolve(NodexRuntime.success(JSONObject().put("exported", false)))
    pendingCertificate = null
    pendingScan = null
    pendingVpn = null; pendingNotification = null; pendingFile = null
    // 原生桥失效仅移除 UI 回调，内核生命周期由 VPN 服务管理。
    super.invalidate()
  }

  companion object {
    // 桥接先按字符数快速拦截，写入值的 UTF-8 字节上限由 SecureStore 最终判定。
    // 存储请求额外预留 1 KiB 容纳键名和 JSON 外层字段。
    internal fun requestLimit(method: String): Int = when (method) {
      "storage.set", "storage.recover" -> SecureStore.MAX_PLAIN_BYTES + 1024
      "configBackup.exportFile" -> 48 * 1024 * 1024
      "configBackup.writeBackground" -> 16 * 1024 * 1024
      else -> 12 * 1024 * 1024
    }

    private const val VPN_REQUEST = 4101
    private const val FILE_REQUEST = 4102
    private const val NOTIFICATION_REQUEST = 4103
    private const val QR_REQUEST = 4104
    private const val MITM_EXPORT_REQUEST = 4105
    private const val BACKUP_REQUEST = 4106
    private const val MAX_CONFIG_BYTES = 10 * 1024 * 1024
    private const val MAX_BACKUP_BYTES = 16 * 1024 * 1024
    private const val MAX_BACKUP_IMAGE = 10 * 1024 * 1024
    private const val MAX_LEGACY_SETTINGS_BYTES = 256 * 1024
  }
}
