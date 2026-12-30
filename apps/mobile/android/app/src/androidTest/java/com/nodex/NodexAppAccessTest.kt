package com.nodex

import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class NodexAppAccessTest {
  private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
  private val missingPackage = "invalid.nodex.missing.testpackage"

  private fun policy(mode: String, allow: List<String> = emptyList(), deny: List<String> = emptyList()) =
    JSONObject().put("mode", mode).put("allow", JSONArray(allow)).put("deny", JSONArray(deny))

  @Test fun freshSettingsAllowAllAndBothListsPersistIndependently() {
    val root = File(context.cacheDir, "app-access-test-${UUID.randomUUID()}").apply { assertTrue(mkdir()) }
    val isolated = object : ContextWrapper(context) { override fun getNoBackupFilesDir(): File = root }
    try {
      assertEquals(AppAccessPolicy.DEFAULT, NodexAppAccess.read(isolated))
      val allowed = "com.example.allowlist"
      val denied = "com.example.denylist"
      val input = policy("all", listOf(allowed, allowed, context.packageName), listOf(denied, context.packageName))
      val parsed = AppAccessPolicy.parse(input, context.packageName)
      assertEquals(AppAccessPolicy("all", listOf(allowed), listOf(denied)), parsed)
      NodexAppAccess.write(isolated, parsed)
      assertEquals(parsed, NodexAppAccess.read(isolated))
      assertEquals(VpnAppAccess("all", emptyList()), parsed.resolve(isolated))
    } finally {
      root.deleteRecursively()
    }
  }

  @Test fun emptyAndUninstalledAllowEntriesNeverFallBackToAllApps() {
    for (allow in listOf(emptyList(), listOf(context.packageName), listOf(missingPackage))) {
      val configured = AppAccessPolicy.parse(policy("allow", allow), context.packageName)
      val failure = runCatching { configured.resolve(context) }.exceptionOrNull()
      assertEquals("APP_ACCESS_EMPTY_ALLOW", (failure as? BridgeFailure)?.code)
    }
    val deny = AppAccessPolicy.parse(policy("deny", deny = listOf(missingPackage)), context.packageName)
    assertEquals(VpnAppAccess("all", emptyList()), deny.resolve(context))
    assertEquals(listOf(missingPackage), deny.deny)
  }

  @Test fun unsupportedModesAndMalformedPackageNamesAreRejected() {
    val malformed = listOf(
      policy("other"),
      policy("deny", deny = listOf("com.example/a")),
      policy("allow").put("allow", JSONArray().put(42)),
    )
    for (value in malformed) {
      val failure = runCatching { AppAccessPolicy.parse(value, context.packageName) }.exceptionOrNull()
      assertEquals("APP_ACCESS_INVALID", (failure as? BridgeFailure)?.code)
    }
  }
}
