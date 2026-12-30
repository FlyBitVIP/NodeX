package com.nodex

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.VpnService
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.text.Collator

/** 两份名单独立保留，VPN 仅读取当前模式对应的名单。 */
internal data class AppAccessPolicy(val mode: String, val allow: List<String>, val deny: List<String>) {
  fun toJson(): JSONObject = JSONObject().put("mode", mode).put("allow", JSONArray(allow)).put("deny", JSONArray(deny))

  @Suppress("DEPRECATION")
  fun resolve(context: Context): VpnAppAccess {
    val selected = when (mode) {
      "allow" -> allow
      "deny" -> deny
      else -> return VpnAppAccess("all", emptyList())
    }
    val installed = selected.filter { name ->
      try {context.packageManager.getApplicationInfo(name, 0).uid != context.applicationInfo.uid}
      catch (_: PackageManager.NameNotFoundException) {false}
    }
    return VpnAppAccess.effective(mode, installed)
  }

  companion object {
    val DEFAULT = AppAccessPolicy("all", emptyList(), emptyList())
    private val packageId = Regex("[a-zA-Z0-9_]+(?:\\.[a-zA-Z0-9_]+)*")

    fun parse(value: JSONObject, ownPackage: String): AppAccessPolicy {
      val mode = value.opt("mode")
      if (mode !is String || mode !in setOf("all", "allow", "deny")) {
        throw BridgeFailure("APP_ACCESS_INVALID", "应用访问控制策略无效")
      }
      fun readList(key: String): List<String> {
        val raw = value.optJSONArray(key) ?: throw BridgeFailure("APP_ACCESS_INVALID", "应用访问控制名单无效")
        val entries = linkedSetOf<String>()
        for (index in 0 until raw.length()) {
          val name = raw.opt(index)
          if (name !is String || name.length > 255 || !packageId.matches(name)) {
            throw BridgeFailure("APP_ACCESS_INVALID", "应用访问控制包含无效包名")
          }
          if (name != ownPackage) entries.add(name)
        }
        return entries.sorted()
      }
      return AppAccessPolicy(mode, readList("allow"), readList("deny"))
    }
  }
}

/** 已根据本机安装情况求值，空黑名单与全部应用的系统行为一致。 */
internal data class VpnAppAccess(val mode: String, val packageNames: List<String>) {
  fun applyTo(builder: VpnService.Builder, ownPackage: String): VpnAppAccess {
    if (mode == "all") return this
    val included = packageNames.filter { name ->
      // 读取应用后仍可能卸载，单个找不到时由最终有效名单决定能否建立 VPN。
      try {
        if (mode == "allow") builder.addAllowedApplication(name) else builder.addDisallowedApplication(name)
        true
      } catch (_: PackageManager.NameNotFoundException) {false}
    }
    val applied = effective(mode, included)
    // 服务需要由本 UID 观察实际 VPN 的默认网络和 DNS，内核出站套接字仍使用 protect。
    if (mode == "allow") builder.addAllowedApplication(ownPackage)
    return applied
  }

  companion object {
    fun effective(mode: String, packages: List<String>): VpnAppAccess {
      if (mode == "allow" && packages.isEmpty()) {
        // Android 从未收到 addAllowedApplication 时默认接管全部应用。
        throw BridgeFailure("APP_ACCESS_EMPTY_ALLOW", "白名单至少需要一个已安装的应用")
      }
      return VpnAppAccess(if (packages.isEmpty()) "all" else mode, packages)
    }
  }
}

/** 应用列表只在设置页按需读取。策略仅保存在本设备应用私有目录。 */
internal object NodexAppAccess {
  private const val ICON_PX = 48
  private const val STATE_FILE = "vpn-app-access.json"

  @Suppress("DEPRECATION")
  fun catalog(context: Context): JSONObject {
    val manager = context.packageManager
    val collator = Collator.getInstance()
    val apps = manager.getInstalledApplications(0).asSequence()
      .filter { it.uid != context.applicationInfo.uid }
      .distinctBy(ApplicationInfo::packageName)
      .map { app ->
        val name = runCatching { app.loadLabel(manager).toString().trim() }.getOrDefault("")
        val system = app.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
        ListedApp(app, name.ifEmpty { app.packageName }, system)
      }.sortedWith { first, second ->
        collator.compare(first.name, second.name).takeUnless { it == 0 }
          ?: first.info.packageName.compareTo(second.info.packageName)
      }
    val rows = JSONArray()
    for (app in apps) {
      val row = JSONObject().put("packageName", app.info.packageName).put("name", app.name).put("system", app.system)
      icon(manager, app.info)?.let { row.put("icon", it) }
      rows.put(row)
    }
    return JSONObject().put("apps", rows)
  }

  private data class ListedApp(val info: ApplicationInfo, val name: String, val system: Boolean)

  private fun icon(manager: PackageManager, app: ApplicationInfo): String? = try {
    val drawable = app.loadIcon(manager).mutate()
    val bitmap = Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888)
    try {
      drawable.setBounds(0, 0, ICON_PX, ICON_PX)
      drawable.draw(Canvas(bitmap))
      val bytes = ByteArrayOutputStream()
      if (bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)) "data:image/png;base64," +
        Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP) else null
    } finally {bitmap.recycle()}
  } catch (_: Exception) {null}

  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, STATE_FILE))

  @Synchronized fun read(context: Context): AppAccessPolicy {
    val file = file(context)
    val raw = try {file.readFully()} catch (error: FileNotFoundException) {
      if (!file.baseFile.exists()) return AppAccessPolicy.DEFAULT
      throw BridgeFailure("APP_ACCESS_READ_FAILED", "无法读取应用访问控制设置")
    } catch (_: Exception) {
      throw BridgeFailure("APP_ACCESS_READ_FAILED", "无法读取应用访问控制设置")
    }
    return try {AppAccessPolicy.parse(JSONObject(raw.toString(Charsets.UTF_8)), context.packageName)}
    catch (_: Exception) {throw BridgeFailure("APP_ACCESS_READ_FAILED", "应用访问控制设置已损坏，无法读取")}
  }

  @Synchronized fun write(context: Context, policy: AppAccessPolicy) {
    val file = file(context)
    val bytes = policy.toJson().toString().toByteArray(Charsets.UTF_8)
    try {
      val output = file.startWrite()
      try {
        output.write(bytes)
        file.finishWrite(output)
      } catch (error: Exception) {
        file.failWrite(output)
        throw error
      }
      // Android AtomicFile 会记录部分提交错误而不抛异常，回读确认后才告知界面已保存。
      if (!file.readFully().contentEquals(bytes)) throw IllegalStateException()
    } catch (_: Exception) {throw BridgeFailure("APP_ACCESS_SAVE_FAILED", "无法保存应用访问控制设置")}
  }
}
