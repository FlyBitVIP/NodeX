package com.nodex

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/** 提交 Android 安装会话前，核对安装包、已安装应用和签名清单的身份。 */
internal object NodexUpdatePackage {
  @Suppress("DEPRECATION")
  fun verify(context: Context, file: File, metadata: JSONObject) {
    val flags = if (Build.VERSION.SDK_INT >= 28) {
      PackageManager.GET_SIGNING_CERTIFICATES
    } else {
      PackageManager.GET_SIGNATURES
    }
    val installed = context.packageManager.getPackageInfo(context.packageName, flags)
    val archive = archiveInfo(context, file)
    if (archive.packageName != context.packageName || metadata.optString("packageId") != context.packageName) {
      throw BridgeFailure("UPDATE_PACKAGE_MISMATCH", "更新包名称与当前应用不一致")
    }
    val build = version(archive)
    if (build <= version(installed) || build != metadata.optLong("build")) {
      throw BridgeFailure("UPDATE_VERSION_MISMATCH", "更新包构建号无效或不是新版本")
    }
    val currentSigners = signerFingerprints(installed)
    val nextSigners = signerFingerprints(archive)
    if (currentSigners.isEmpty() || nextSigners.isEmpty()) {
      throw BridgeFailure("UPDATE_SIGNATURE_UNAVAILABLE", "系统未能读取当前应用或更新包的签名")
    }
    if (nextSigners != currentSigners) {
      throw BridgeFailure("UPDATE_SIGNATURE_MISMATCH", "更新包签名与当前应用不一致")
    }
    val expected = metadata.optString("publisherIdentity").lowercase().removePrefix("sha256:").replace(":", "")
    if (expected !in nextSigners) {
      throw BridgeFailure("UPDATE_PUBLISHER_MISMATCH", "更新包签名与发布清单的身份不一致")
    }
  }

  @Suppress("DEPRECATION")
  fun archiveInfo(context: Context, file: File): PackageInfo {
    // 部分 Android 版本的 APK 归档解析只认 GET_SIGNATURES 来触发证书读取。
    // 同时请求新标志，以便 Android 9 及以上仍取实际签署该 APK 的证书集合。
    val flags = PackageManager.GET_SIGNATURES or
      (if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else 0)
    return context.packageManager.getPackageArchiveInfo(file.path, flags)
      ?: throw BridgeFailure("INVALID_APK", "无法读取安装包信息")
  }

  @Suppress("DEPRECATION")
  private fun signerFingerprints(info: PackageInfo): Set<String> {
    val signers = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
    val sha256 = MessageDigest.getInstance("SHA-256")
    return signers.orEmpty().map { signer ->
      sha256.digest(signer.toByteArray()).joinToString("") { "%02x".format(it.toInt() and 255) }
    }.toSet()
  }

  @Suppress("DEPRECATION")
  private fun version(info: PackageInfo): Long =
    if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
}
