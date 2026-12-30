package com.nodex

import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class NodexAccountSettingsTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()

  @Test fun portalBoundsAndSeparateSessions() {
    val site = PortalSite("profile-test", "https://test.example/panel")
    assertEquals("https://test.example/panel/portal?nodex-client=1", site.entry)
    assertEquals(PortalSite.Target.INTERNAL, site.classify("https://test.example:443/panel/orders"))
    assertEquals(PortalSite.Target.BROWSER, site.classify("https://test.example/panel-old/orders"))
    assertEquals(PortalSite.Target.BROWSER, site.classify("https://test.example:8443/panel/orders"))
    assertEquals(PortalSite.Target.BROWSER, site.classify("https://test.example/panel/api/guest/client-checkout/" + "a".repeat(64)))
    assertEquals(PortalSite.Target.IMPORT, site.classify("clash://install-config?url=https%3A%2F%2Ftest.example"))
    assertEquals("https://test.example/panel/assets/main.js?v=1", site.assetAtPrefix("https://test.example/assets/main.js?v=1"))
    assertNull(site.assetAtPrefix("https://test.example/panel/assets/main.js"))
    assertNull(site.assetAtPrefix("https://second.example/assets/main.js"))
    assertNull(site.assetAtPrefix("https://test.example/api/auth/me"))
    for (url in listOf("data:text/html,hello", "file:///sdcard/qa", "intent://checkout", "https://user@test.example/panel", "https://test.example/panel/%2e%2e/orders")) {
      assertEquals(url, PortalSite.Target.BLOCK, site.classify(url))
    }
    assertEquals(site.partition, PortalSite("profile-test", "https://test.example/panel").partition)
    assertNotEquals(site.partition, PortalSite("profile-two", "https://test.example/panel").partition)
    assertNotEquals(site.partition, PortalSite("profile-test", "https://second.example/panel").partition)
  }

  @Test fun legacyDefaultWebViewRemainsBoundToItsFirstSubscription() {
    val base = instrumentation.targetContext
    val root = File(base.cacheDir, "legacy-portal-test-" + UUID.randomUUID()).apply {assertTrue(mkdir())}
    fun portalContext() = object : ContextWrapper(base) { override fun getNoBackupFilesDir(): File = root }
    val origin = "https://nodex-qa.invalid"
    val first = PortalSite("first", origin).partition
    try {
      assertTrue(LegacyPortalPartition.claim(portalContext(), first))
      assertTrue(LegacyPortalPartition.claim(portalContext(), first))
      assertFalse(LegacyPortalPartition.claim(portalContext(), PortalSite("second", origin).partition))
      assertFalse(LegacyPortalPartition.claim(portalContext(), PortalSite("first", "$origin/other").partition))
      assertEquals(first, File(root, "portal-webview-owner").readText(Charsets.US_ASCII))
    } finally {
      root.deleteRecursively()
    }
  }

  /** 通过 WebView 自己的 CookieManager 验证同一域名下的两个订阅不会串用登录态。 */
  @Test fun webViewCookieSessionsSurviveReopeningOnlyForTheirOwnProfile() {
    assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
    val origin = "https://nodex-qa.invalid"
    val a = PortalSite("instrumented-account-a", origin).partition
    val b = PortalSite("instrumented-account-b", origin).partition
    instrumentation.runOnMainSync {
      fun withPartition(id: String, block: (android.webkit.CookieManager) -> Unit) {
        val web = WebView(instrumentation.targetContext)
        try {
          WebViewCompat.setProfile(web, id)
          block(WebViewCompat.getProfile(web).cookieManager)
        } finally {web.destroy()}
      }
      val clear = "session=; Path=/; Max-Age=0; Secure"
      try {
        withPartition(b) { it.setCookie(origin, clear) }
        withPartition(a) { it.setCookie(origin, "session=qa-a; Path=/; Secure"); it.flush() }
        withPartition(b) { assertFalse(it.getCookie(origin).orEmpty().contains("session=qa-a")) }
        withPartition(a) { assertTrue(it.getCookie(origin).orEmpty().contains("session=qa-a")); it.setCookie(origin, clear) }
        withPartition(a) { assertFalse(it.getCookie(origin).orEmpty().contains("session=qa-a")) }
      } finally { withPartition(a) {it.setCookie(origin, clear)}; withPartition(b) {it.setCookie(origin, clear)} }
    }
  }

  @Test fun backgroundImportIsBoundedAndKeepsOnlySavedSelection() {
    val base = instrumentation.targetContext
    val isolated = File(base.cacheDir, "background-test-" + UUID.randomUUID()).apply {assertTrue(mkdir())}
    val images = BackgroundImages(object : ContextWrapper(base) { override fun getFilesDir(): File = isolated })
    val bytes = ByteArrayOutputStream()
    val source = Bitmap.createBitmap(3000, 48, Bitmap.Config.ARGB_8888)
    try { assertTrue(source.compress(Bitmap.CompressFormat.PNG, 100, bytes)) } finally { source.recycle() }
    val unrelated = File(isolated, "appearance/keep.txt")
    fun readFile(uri: String) = File(requireNotNull(Uri.parse(uri).path))
    try {
      val first = images.saveStream(bytes.toByteArray().inputStream(), "测试图片.png")
      assertEquals("测试图片.png", first.getString("name"))
      val previous = readFile(first.getString("uri"))
      val bounds = BitmapFactory.Options().apply {inJustDecodeBounds = true}
      BitmapFactory.decodeFile(previous.path, bounds)
      assertTrue(bounds.outWidth in 1..2048)
      val keep = images.saveStream(bytes.toByteArray().inputStream(), "新图片.png").getString("uri")
      unrelated.writeText("keep")
      images.prune("file:///outside.png")
      assertTrue(previous.exists())
      images.prune(keep)
      assertFalse(previous.exists())
      assertTrue(readFile(keep).exists())
      assertTrue(unrelated.exists())
      try { images.saveStream("not an image".byteInputStream(), "test.jpg"); fail("无效内容不能保存") } catch (_: BridgeFailure) {}
      images.prune("")
      assertFalse(readFile(keep).exists())
      assertTrue(unrelated.exists())
    } finally {
      // 仅清理为本条测试创建的私有临时目录。
      isolated.deleteRecursively()
    }
  }
}
