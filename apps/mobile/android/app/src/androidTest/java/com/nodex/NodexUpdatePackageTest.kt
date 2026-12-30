package com.nodex

import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.MessageDigest

@Suppress("DEPRECATION")
@RunWith(AndroidJUnit4::class)
class NodexUpdatePackageTest {
  private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
  private val apk get() = File(context.applicationInfo.sourceDir)

  @Test fun apkArchiveReportsTheActualInstalledSigners() {
    // 使用真实 APK 和系统解析器。Android 9/10 仅传新标志时不会收集 APK 文件的证书。
    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
      else PackageManager.GET_SIGNATURES
    val installed = context.packageManager.getPackageInfo(context.packageName, flags)
    val archive = NodexUpdatePackage.archiveInfo(context, apk)
    val expected = signerDigests(installed)
    assertTrue("已安装的应用须提供签名证书", expected.isNotEmpty())
    assertEquals(context.packageName, archive.packageName)
    assertEquals("同一份 APK 的签名证书须与已安装版本一致", expected, signerDigests(archive))
  }

  @Test fun currentBuildIsRejectedEvenWithTheCorrectPackageAndSigner() {
    val archive = NodexUpdatePackage.archiveInfo(context, apk)
    val build = if (Build.VERSION.SDK_INT >= 28) archive.longVersionCode else archive.versionCode.toLong()
    val metadata = JSONObject()
      .put("verified", true)
      .put("packageId", context.packageName)
      .put("build", build)
      .put("publisherIdentity", signerDigests(archive).first())

    try {
      NodexUpdatePackage.verify(context, apk, metadata)
      fail("同构建号的安装包不能作为在线更新安装")
    } catch (error: BridgeFailure) {
      assertEquals("UPDATE_VERSION_MISMATCH", error.code)
    }
  }

  private fun signerDigests(info: PackageInfo): Set<String> {
    val signers = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
    return signers.orEmpty().map { signer ->
      MessageDigest.getInstance("SHA-256").digest(signer.toByteArray())
        .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
    }.toSet()
  }
}
