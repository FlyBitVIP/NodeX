package com.nodex

import android.appwidget.AppWidgetHost
import android.appwidget.AppWidgetHostView
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.content.ServiceConnection
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.VpnService
import android.net.Uri
import android.os.SystemClock
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.system.Os
import android.util.Base64
import android.util.Log
import android.widget.TextView
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.Callback
import com.facebook.react.bridge.PromiseImpl
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import io.nodex.core.mobile.Mobile
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.UUID
import java.net.InetSocketAddress
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** 使用目标应用真实 Keystore／系统 VPN，未获系统授权的 TUN 用例明确跳过。 */
@RunWith(AndroidJUnit4::class)
class NodexNativeTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
  private val context get() = instrumentation.targetContext

  /** MainActivity 是 singleTask；回到已存在的任务只会触发 onNewIntent，不会再创建 Activity。 */
  private fun resumeMainActivity(): MainActivity {
    context.startActivity(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    val monitor = ActivityLifecycleMonitorRegistry.getInstance()
    val deadline = SystemClock.elapsedRealtime() + 10_000
    while (SystemClock.elapsedRealtime() < deadline) {
      var current: MainActivity? = null
      instrumentation.runOnMainSync {current = monitor.getActivitiesInStage(Stage.RESUMED).filterIsInstance<MainActivity>().firstOrNull()}
      current?.let {return it}
      SystemClock.sleep(40)
    }
    error("Nodex 窗口未恢复前台")
  }

  private fun pressHomeAndWait() {
    // 通过系统 Home 键退出窗口，避免只验证 Activity 自己调用 moveTaskToBack 的路径。
    ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_HOME")).use {
      it.readBytes()
    }
    val monitor = ActivityLifecycleMonitorRegistry.getInstance()
    val deadline = SystemClock.elapsedRealtime() + 5_000
    while (SystemClock.elapsedRealtime() < deadline) {
      var visible = false
      instrumentation.runOnMainSync {
        visible = monitor.getActivitiesInStage(Stage.RESUMED).any { it is MainActivity }
      }
      if (!visible) return
      SystemClock.sleep(40)
    }
    fail("按 Home 后 Nodex 窗口仍在前台")
  }

  private fun currentBridge(): NodexBridge {
    val app = resumeMainActivity().application as MainApplication
    // 冷启动时 ReactContext 可能先于 JS 和原生模块注册完成。
    val deadline = SystemClock.elapsedRealtime() + 30_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val bridge = app.reactHost.currentReactContext?.getNativeModule("NodexBridge") as? NodexBridge
      if (bridge != null) return bridge
      SystemClock.sleep(50)
    }
    error("Nodex 原生模块未在冷启动期限内注册")
  }

  @Test fun automaticUpdateOpensSystemConfirmationWhenActivityIsForeground() {
    val activity = resumeMainActivity()
    val confirmationAction = "com.nodex.test.UPDATE_CONFIRMATION"
    // 仪器测试拦截安装 Activity，仅验证安装请求。
    val monitor = instrumentation.addMonitor(IntentFilter(confirmationAction), null, true)
    try {
      val callback = Intent(NodexAppUpdate.RESULT_ACTION)
        .putExtra("com.nodex.UPDATE_SESSION", 123456)
        .putExtra("com.nodex.UPDATE_AUTOMATIC", true)
        .putExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_PENDING_USER_ACTION)
        .putExtra(Intent.EXTRA_INTENT, Intent(activity, MainActivity::class.java).setAction(confirmationAction))
      instrumentation.runOnMainSync { NodexAppUpdate.receive(activity, callback) }
      assertEquals("自动更新也必须将 Android 要求的确认展示给用户", 1, monitor.hits)
    } finally {
      instrumentation.removeMonitor(monitor)
    }
  }

  @Test fun schemeQueueOnlyAcceptsExplicitInstallIntentsAndIsBounded() = synchronized(PendingLinks) {
    PendingLinks.poll()
    try {
      for (bad in listOf("file://install-config?url=x", "nodex://stop", "https://example.com")) PendingLinks.receive(Intent(Intent.ACTION_VIEW, Uri.parse(bad)))
      assertEquals(0, PendingLinks.poll().length())
      repeat(10) {PendingLinks.receive(Intent(Intent.ACTION_VIEW, Uri.parse("nodex://install-config?url=https%3A%2F%2Fexample.com%2F$it")))}
      val links = PendingLinks.poll()
      assertEquals(8, links.length())
      assertTrue(links.getString(0).endsWith("%2F2"))
      assertEquals(0, PendingLinks.poll().length())
      PendingLinks.receive(Intent(Intent.ACTION_VIEW, Uri.parse("clash://install-config?url=https%3A%2F%2Fexample.com")))
      assertEquals(1, PendingLinks.poll().length())
    } finally {PendingLinks.poll()}
  }

  @Suppress("DEPRECATION")
  @Test fun lightweightObservationIsNotBlockedByFourNetworkJobs() {
    // 直接验证原生桥，不依赖调试版 JS 的 Metro 服务或模拟器中的既有界面。
    val bridge = NodexBridge(BridgeReactContext(context))
    NodexRuntime.ensureInitialized(context)
    val entered = CountDownLatch(4)
    val release = CountDownLatch(1)
    val exited = CountDownLatch(4)
    val observed = CountDownLatch(1)
    try {
      // 同进程冷启动时工作池可能还在读取配置；先等四个任务同时阻塞，再单独计时观测请求。
      repeat(4) {
        NodexRuntime.worker.execute {
          entered.countDown()
          try { release.await(20, TimeUnit.SECONDS) } finally { exited.countDown() }
        }
      }
      assertTrue("普通网络工作池应确实已被四个任务占满", entered.await(10, TimeUnit.SECONDS))
      NodexRuntime.observationWorker.execute {observed.countDown()}
      assertTrue("只读观测不能排在网络测速后等待", observed.await(2, TimeUnit.SECONDS))

      val progressReady = CountDownLatch(1)
      var rawProgress: String? = null
      val payload = JSONObject().put("id", UUID.randomUUID().toString()).toString()
      bridge.invoke("updates.progress", payload, PromiseImpl(Callback { args ->
        rawProgress = args.singleOrNull() as? String
        progressReady.countDown()
      }, Callback {progressReady.countDown()}))
      assertTrue("更新进度不能排在普通网络任务后等待", progressReady.await(2, TimeUnit.SECONDS))
      val progress = NodexRuntime.requireOk(requireNotNull(rawProgress))
      assertFalse(progress.getBoolean("active"))
      assertEquals(0L, progress.getLong("receivedBytes"))
      assertEquals(0L, progress.getLong("totalBytes"))
      assertEquals("观测返回前，普通网络任务不能提前释放", 4L, exited.count)
    } finally {
      release.countDown()
      bridge.invalidate()
      assertTrue("网络测试任务未退出", exited.await(5, TimeUnit.SECONDS))
    }
  }

  /** 一份 6.25 MiB 的订阅同时保存原文和解析结果，整体会超过通用请求的 12 MiB 上限。 */
  @Suppress("DEPRECATION")
  @Test fun largeClientStateUsesSecureStorageLimitWithoutChangingOtherBridgeLimits() {
    val key = "nodex.test.large-" + UUID.randomUUID()
    val config = "x".repeat(6400 * 1024)
    val payload = JSONObject().put("key", key)
      .put("value", JSONObject().put("source", config).put("parsed", config)).toString()
    assertTrue(payload.length > NodexBridge.requestLimit("core.validate"))
    assertEquals(12 * 1024 * 1024, NodexBridge.requestLimit("core.validate"))
    for (method in listOf("storage.set", "storage.recover")) {
      assertTrue(NodexBridge.requestLimit(method) > SecureStore.MAX_PLAIN_BYTES)
    }
    val bridge = NodexBridge(BridgeReactContext(context))
    val store = SecureStore(context)
    try {
      val completed = CountDownLatch(1)
      var response: String? = null
      bridge.invoke("storage.set", payload, PromiseImpl(Callback { args ->
        response = args.singleOrNull() as? String
        completed.countDown()
      }, Callback {completed.countDown()}))
      assertTrue(completed.await(30, TimeUnit.SECONDS))
      assertTrue(NodexRuntime.requireOk(requireNotNull(response)).getBoolean("saved"))
      val stored = store.get(key) as JSONObject
      assertEquals(config.length, stored.getString("source").length)
      assertTrue(stored.getString("parsed") == config)
    } finally {
      bridge.invalidate()
      store.remove(key)
    }
  }

  @Test fun clientStateIsReadableJsonAndCorruptionDoesNotEraseOldFile() {
    val store = SecureStore(context)
    val key = "nodex.native-instrumentation-test"
    val hash = MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it.toInt() and 255) }
    val file = File(context.filesDir, "secure-state/$hash.bin")
    try {
      val state = JSONObject().put("token", "test-only-测试").put("theme", "dark")
      store.set(key, state)
      assertEquals("dark", (store.get(key) as JSONObject).getString("theme"))
      // 普通配置按 UTF-8 JSON 持久化。模拟写入中断，已读过的记录也不能覆盖损坏的内容。
      assertEquals(state.toString(), file.readText(Charsets.UTF_8))
      val incomplete = file.readBytes().dropLast(1).toByteArray()
      file.writeBytes(incomplete)
      try {store.get(key); fail("截断的 JSON 应被拒绝")} catch (error: BridgeFailure) {assertEquals("STORAGE_CORRUPT", error.code)}
      try {store.set(key, JSONObject()); fail("不能用空状态覆盖损坏的配置")} catch (error: BridgeFailure) {assertEquals("STORAGE_CORRUPT", error.code)}
      assertArrayEquals("解析失败不能自动删除原文件", incomplete, file.readBytes())
    } finally {
      // 清理范围仅限本用例的存储键。
      file.delete()
    }
  }

  @Test fun clientStateRestoresInterruptedJsonWriteWithoutCreatingKey() {
    val alias = "nodex.storage-instrumentation-" + UUID.randomUUID()
    val directory = File(context.cacheDir, alias)
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val key = "nodex.client.v1"
    try {
      SecureStore(directory, alias).set(key, JSONObject().put("profiles", JSONArray().put("test-profile")))
      val file = requireNotNull(directory.listFiles()).single()
      val backup = File(directory, file.name + ".bak")
      val original = file.readBytes()
      assertFalse(keyStore.containsAlias(alias))
      assertTrue(file.renameTo(backup))
      assertFalse(file.exists())
      val reopened = SecureStore(directory, alias)
      assertEquals("test-profile", (reopened.get(key) as JSONObject).getJSONArray("profiles").getString(0))
      assertArrayEquals(original, file.readBytes())
      assertFalse(backup.exists())
      reopened.set("new-preferences", JSONObject().put("enabled", true))
      assertTrue((SecureStore(directory, alias).get("new-preferences") as JSONObject).getBoolean("enabled"))
      assertFalse(keyStore.containsAlias(alias))
      assertArrayEquals(original, file.readBytes())
    } finally {
      keyStore.deleteEntry(alias)
      directory.deleteRecursively()
    }
  }

  @Test fun mitmWrappingSecretIsNotInReactNativeStorage() {
    val root = File(context.cacheDir, "mitm-storage-test-" + UUID.randomUUID()).apply { assertTrue(mkdir()) }
    val isolated = object : ContextWrapper(context) {
      override fun getFilesDir(): File = File(root, "files")
      override fun getNoBackupFilesDir(): File = File(root, "no-backup")
    }
    try {
      val key = "ca-wrap-key"
      val client = SecureStore(isolated)
      SecureStore.forMitm(isolated).set(key, "MITM_TEST_KEY")
      assertNull(client.get(key))
      client.set(key, "CLIENT_TEST_KEY")
      assertEquals("CLIENT_TEST_KEY", client.get(key))
      assertEquals("MITM_TEST_KEY", SecureStore.forMitm(isolated).get(key))
      // HTTPS 调试私钥仍要求密文保护。认证失败时必须拒绝读和写，且不影响同名普通配置。
      val privateFile = requireNotNull(File(isolated.noBackupFilesDir, "https-debug").listFiles()).single()
      val cipher = privateFile.readBytes()
      assertFalse(String(cipher, Charsets.ISO_8859_1).contains("MITM_TEST_KEY"))
      cipher[cipher.lastIndex] = (cipher.last().toInt() xor 1).toByte()
      privateFile.writeBytes(cipher)
      val reopened = SecureStore.forMitm(isolated)
      try {reopened.get(key); fail("篡改密文应被拒绝")} catch (error: BridgeFailure) {assertEquals("STORAGE_DECRYPT_FAILED", error.code)}
      try {reopened.set(key, "new"); fail("不能覆盖损坏的密文")} catch (error: BridgeFailure) {assertEquals("STORAGE_DECRYPT_FAILED", error.code)}
      assertArrayEquals(cipher, privateFile.readBytes())
      assertEquals("CLIENT_TEST_KEY", client.get(key))
    } finally {
      // 仅清理此测试创建的数据目录，保留应用设置与 Keystore 中的密钥。
      root.deleteRecursively()
    }
  }

  @Test fun mitmBridgeReadsStatusButRejectsNativeKeySetup() {
    val bridge = currentBridge()
    fun invoke(method: String): JSONObject {
      val done = CountDownLatch(1)
      var raw: String? = null
      bridge.invoke(method, "{}", PromiseImpl(Callback { args ->
        raw = args.singleOrNull() as? String
        done.countDown()
      }, Callback { done.countDown() }))
      assertTrue("$method 未按时响应", done.await(5, TimeUnit.SECONDS))
      return JSONObject(requireNotNull(raw))
    }
    val status = invoke("mitm.get")
    assertTrue(status.getBoolean("ok"))
    assertTrue(status.getJSONObject("data").getBoolean("supported"))
    val setup = invoke("mitm.key.setup")
    assertFalse(setup.getBoolean("ok"))
    assertEquals("UNKNOWN_METHOD", setup.getJSONObject("error").getString("code"))
    if (!status.getJSONObject("data").has("certificate")) {
      val missing = invoke("mitm.export")
      assertEquals("MITM_CERTIFICATE", missing.getJSONObject("error").getString("code"))
      assertFalse(invoke("mitm.get").getJSONObject("data").has("certificate"))
    }
  }

  /** 此用例依赖进程内 Go 单例首次初始化时绑定的独立测试目录。 */
  @Test fun mitmCertificateAndLoopbackLifecycle() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedMitm") == "true")
    val root = File(context.cacheDir, "mitm-lifecycle-test-" + UUID.randomUUID()).apply { assertTrue(mkdir()) }
    val isolated = object : ContextWrapper(context) {
      override fun getFilesDir(): File = root
      override fun getNoBackupFilesDir(): File = File(root, "no-backup")
    }
    fun invoke(method: String, payload: JSONObject = JSONObject()): JSONObject =
      NodexRuntime.requireOk(NodexMitm.invoke(isolated, method, payload))
    var ready = false
    try {
      val initial = invoke("mitm.get")
      assertTrue("调试设置必须位于测试目录", File(root, "mihomo").isDirectory)
      ready = true
      assertTrue(initial.getBoolean("supported"))
      assertFalse(initial.getBoolean("enabled"))
      assertFalse(initial.has("certificate"))
      invoke("mitm.configure", JSONObject().put("hosts", JSONArray().put("localhost:8443")))
      val certificate = invoke("mitm.certificate")
      val bytes = NodexMitm.exportCertificate(isolated)
      val ca = CertificateFactory.getInstance("X.509").generateCertificate(bytes.inputStream()) as X509Certificate
      assertTrue(ca.basicConstraints >= 0)
      val fingerprint = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02X".format(it.toInt() and 255) }
      assertEquals(certificate.getString("fingerprint"), fingerprint)
      val enabled = invoke("mitm.set", JSONObject().put("enabled", true).put("ownerPid", 1))
      assertTrue(enabled.getBoolean("enabled"))
      val address = enabled.getString("proxyAddress")
      assertTrue(address.startsWith("127.0.0.1:"))
      val user = enabled.getString("proxyUser")
      val password = enabled.getString("proxyPassword")
      assertTrue(password.isNotBlank())
      val auth = Base64.encodeToString("$user:$password".toByteArray(Charsets.US_ASCII), Base64.NO_WRAP)
      fun connect(authority: String, credentials: String? = null): Int {
        return Socket().use { socket ->
          socket.connect(InetSocketAddress("127.0.0.1", address.substringAfter(':').toInt()), 3_000)
          socket.soTimeout = 3_000
          val authorization = credentials?.let { "Proxy-Authorization: Basic $it\r\n" }.orEmpty()
          val request = "CONNECT $authority HTTP/1.1\r\nHost: $authority\r\n$authorization\r\n"
          socket.getOutputStream().write(request.toByteArray(Charsets.US_ASCII))
          socket.getInputStream().bufferedReader(Charsets.US_ASCII).readLine().split(' ')[1].toInt()
        }
      }
      assertEquals(407, connect("localhost:8443"))
      assertEquals(403, connect("localhost:8444", auth))
      // 仅检查回环 CONNECT 握手，关闭套接字前不发送上游 HTTP 请求。
      assertEquals(200, connect("localhost:8443", auth))
      assertTrue(invoke("mitm.clear").getBoolean("cleared"))
      val disabled = invoke("mitm.set", JSONObject().put("enabled", false))
      assertFalse(disabled.getBoolean("enabled"))
      assertFalse(disabled.has("proxyPassword"))
      val core = NodexRuntime.requireOk(NodexRuntime.invoke(isolated, "core.snapshot"))
      assertEquals("stopped", core.getString("state"))
    } finally {
      if (ready) runCatching { invoke("mitm.set", JSONObject().put("enabled", false)) }
      root.deleteRecursively()
    }
  }

  private fun service(action: String, payload: JSONObject = JSONObject()): JSONObject {
    val done = CountDownLatch(1)
    var raw = ""
    NodexVpnService.submit(context, action, payload) {raw = it; done.countDown()}
    assertTrue("系统服务没有在期限内响应", done.await(20, TimeUnit.SECONDS))
    val reply = JSONObject(raw)
    assertTrue(reply.optJSONObject("error")?.optString("message") ?: raw, reply.optBoolean("ok"))
    return reply.optJSONObject("data") ?: JSONObject()
  }

  /** 停止服务后 NetworkAgent 仍可能短暂出现在系统列表；等待系统确认，不主动断开既有 VPN。 */
  private fun awaitNoVpn(connectivity: ConnectivityManager): Boolean {
    val deadline = SystemClock.elapsedRealtime() + 5_000
    do {
      if (connectivity.allNetworks.none { network ->
        connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
      }) return true
      SystemClock.sleep(50)
    } while (SystemClock.elapsedRealtime() < deadline)
    return false
  }

  /** 仅在显式指定的测试模拟器建立 VPN，通过系统的实际 UID 范围验证白名单和黑名单。 */
  @Test fun appAccessRecreatesVpnWithExpectedUidRanges() {
    assumeTrue("仅在隔离模拟器使用 -e appAccessVpn true", InstrumentationRegistry.getArguments().getString("appAccessVpn") == "true")
    NodexRuntime.ensureInitialized(context)
    fun snapshot() = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assumeTrue("保留已有 VPN 会话", snapshot().getString("state") == "stopped")
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
    assumeTrue("测试前系统不能有活动的 VPN", awaitNoVpn(connectivity))
    assumeTrue("需要测试模拟器的 VPN 授权", VpnService.prepare(context) == null)

    // AOSP 镜像往往没有 Google 应用。依据设备实际安装情况选取两个不同的普通应用 UID。
    val manager = context.packageManager
    val ownUid = context.applicationInfo.uid
    val candidates = manager.getInstalledApplications(0)
      .filter { it.uid != ownUid && it.uid >= android.os.Process.FIRST_APPLICATION_UID && it.enabled }
      .distinctBy { it.uid }
    assertTrue("测试需要两个不同 UID 的已安装应用", candidates.size >= 2)
    val (includedApp, otherApp) = candidates
    val included = includedApp.packageName
    val other = otherApp.packageName
    val includedUid = includedApp.uid
    val otherUid = otherApp.uid

    val bridge = currentBridge()
    fun invoke(method: String, payload: JSONObject = JSONObject()): JSONObject {
      val done = CountDownLatch(1)
      var raw: String? = null
      bridge.invoke(method, payload.toString(), PromiseImpl(Callback { args ->
        raw = args.singleOrNull() as? String
        done.countDown()
      }, Callback { done.countDown() }))
      assertTrue("应用访问控制桥接没有响应", done.await(20, TimeUnit.SECONDS))
      return JSONObject(checkNotNull(raw) { "应用访问控制桥接没有返回 JSON" })
    }
    fun policy(mode: String, allow: List<String> = emptyList(), deny: List<String> = emptyList()) =
      JSONObject().put("mode", mode).put("allow", JSONArray(allow)).put("deny", JSONArray(deny))
    fun save(payload: JSONObject): JSONObject = NodexRuntime.requireOk(invoke("appAccess.save", payload).toString())
    fun dumpService(name: String): String {
      val descriptor = instrumentation.uiAutomation.executeShellCommand("dumpsys $name")
      return ParcelFileDescriptor.AutoCloseInputStream(descriptor).bufferedReader().use { it.readText() }
    }
    fun assertUidRouting(includeSelected: Boolean, includeOther: Boolean) {
      // 旧版系统只在 connectivity 输出当前 VPN 的 UID 范围。两种格式都限定本应用的活动网络。
      val caps = dumpService("vpn_management").lineSequence()
        .dropWhile { it.trim() != "Active package name: ${context.packageName}" }.drop(1)
        .takeWhile { !it.trimStart().startsWith("Active package name:") }
        .firstOrNull { it.trimStart().startsWith("NetworkCapabilities:") && it.contains("Uids:") }
        ?: dumpService("connectivity").lineSequence().firstOrNull {
          it.contains("VPN CONNECTED") && it.contains("VpnTransportInfo") && Regex("OwnerUid: $ownUid\\b").containsMatchIn(it)
        }
        ?: throw AssertionError("系统未报告 Nodex VPN")
      val rawRanges = Regex("Uids:\\s*<?\\{([^}]+)\\}").find(caps)?.groupValues?.get(1)
        ?: throw AssertionError("系统 VPN 未报告 UID 范围")
      val ranges = rawRanges.split(',').map { entry ->
        val bounds = entry.trim().split('-')
        bounds.first().toInt()..bounds.last().toInt()
      }
      assertEquals("已选应用 $included 的 VPN 范围与所选策略不符", includeSelected, ranges.any { includedUid in it })
      assertEquals("未选中的测试应用的 VPN 范围与所选策略不符", includeOther, ranges.any { otherUid in it })
      assertTrue("策略仍应包含 Nodex 自身以完成 VPN 就绪检测", ranges.any { ownUid in it })
    }

    // 直接保留原策略对象，恢复时不要求原名单里仍然有已安装的应用。
    val original = NodexAppAccess.read(context)
    var attemptedStart = false
    val allow = policy("allow", listOf(included), listOf(included))
    try {
      val apps = NodexRuntime.requireOk(invoke("appAccess.list").toString()).getJSONArray("apps")
      val rows = (0 until apps.length()).map { apps.getJSONObject(it) }.associateBy { it.getString("packageName") }
      assertTrue("安装应用列表要能选中这两个已安装的测试应用", included in rows && other in rows)
      assertTrue("Nodex 自己的 UID 由服务保留，列表应只展示可选应用", context.packageName !in rows)
      assertEquals("allow", save(allow).getString("mode"))
      attemptedStart = true
      val config = """
        proxies:
          - {name: AppAccessTest, type: ss, server: 127.0.0.1, port: 9, cipher: aes-128-gcm, password: test-only}
        rules:
          - MATCH,DIRECT
      """.trimIndent()
      val started = service("start", JSONObject().put("config", config).put("revision", "app-access-instrumentation"))
      val generation = started.getLong("generation")
      val allowNetwork = connectivity.activeNetwork
      assertTrue(started.getBoolean("tun"))
      assertUidRouting(includeSelected = true, includeOther = false)

      val stale = invoke("appAccess.save", policy("allow", listOf("invalid.nodex.missing.testpackage")))
      assertFalse("已卸载应用组成的白名单必须拒绝", stale.getBoolean("ok"))
      assertEquals(allowNetwork, connectivity.activeNetwork)
      val unchanged = NodexRuntime.requireOk(invoke("appAccess.load").toString())
      assertEquals("allow", unchanged.getString("mode"))
      assertEquals(included, unchanged.getJSONArray("allow").getString(0))
      assertUidRouting(includeSelected = true, includeOther = false)

      assertEquals("deny", save(policy("deny", listOf(included), listOf(included))).getString("mode"))
      val denied = snapshot()
      assertEquals("只重建系统 TUN，保留 Mihomo 代次", generation, denied.getLong("generation"))
      assertTrue(denied.getBoolean("tun"))
      assertUidRouting(includeSelected = false, includeOther = true)

      assertEquals("all", save(policy("all", listOf(included), listOf(included))).getString("mode"))
      assertTrue(snapshot().getBoolean("tun"))
      assertUidRouting(includeSelected = true, includeOther = true)
    } finally {
      try { if (attemptedStart) service("stop") }
      finally { NodexAppAccess.write(context, original) }
    }
  }

  @Test fun disconnectedDelayUsesAndroidBridgeAndLeavesVpnStopped() {
    NodexRuntime.ensureInitialized(context)
    val before = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assumeTrue("有现存连接时保持原连接", before.getString("state") == "stopped")
    val bridge = currentBridge()

    // 所有并发请求完成 HTTP CONNECT 握手后，服务端才返回响应。
    val workers = 12
    ServerSocket(0, workers, InetAddress.getByName("127.0.0.1")).use { server ->
      val entered = CountDownLatch(workers)
      val done = CountDownLatch(workers)
      val allowResponses = CountDownLatch(1)
      val replies = arrayOfNulls<String>(workers)
      val config = buildString {
        append("proxies:\n")
        repeat(workers) { index ->
          append("  - {name: Preview$index, type: http, server: 127.0.0.1, port: ${server.localPort}}\n")
        }
        append("rules: ['MATCH,DIRECT']\n")
      }
      val serverTask = thread(isDaemon = true, name = "nodex-preview-probe") {
        runCatching {
          repeat(workers) {
            val accepted = server.accept()
            thread(isDaemon = true, name = "nodex-preview-peer") {
              runCatching {
                accepted.use { socket ->
                  socket.soTimeout = 12_000
                  val reader = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
                  val writer = socket.getOutputStream().bufferedWriter(Charsets.US_ASCII)
                  fun headers() {while (!reader.readLine().isNullOrEmpty()) { /* 读完整个请求头。 */ }}
                  check(reader.readLine().startsWith("CONNECT "))
                  headers()
                  writer.write("HTTP/1.1 200 Connection established\r\n\r\n"); writer.flush()
                  var first = true
                  while (reader.readLine()?.startsWith("HEAD ") == true) {
                    headers()
                    if (first) {first = false; entered.countDown()}
                    check(allowResponses.await(12, TimeUnit.SECONDS))
                    writer.write("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n"); writer.flush()
                  }
                }
              }
            }
          }
        }
      }
      try {
        repeat(workers) { index ->
          val payload = JSONObject().put("name", "Preview$index").put("revision", "android-preview-instrumentation")
            .put("url", "http://127.0.0.1/generate_204").put("timeout", 12_000).put("config", config)
          bridge.invoke("core.previewDelay", payload.toString(), PromiseImpl(Callback { args ->
            replies[index] = args.singleOrNull() as? String; done.countDown()
          }, Callback { done.countDown() }))
        }
        assertTrue("Android 测速请求没有全部并发到达实际节点", entered.await(8, TimeUnit.SECONDS))
      } finally {allowResponses.countDown()}
      assertTrue("Android 桥未返回全部测速结果", done.await(5, TimeUnit.SECONDS))
      replies.forEachIndexed { index, raw ->
        val data = NodexRuntime.requireOk(checkNotNull(raw))
        assertEquals("Preview$index", data.getString("name"))
        assertTrue(data.getInt("delay") > 0)
      }
      serverTask.join(1_000)
    }
    val after = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assertEquals("stopped", after.getString("state"))
    assertEquals(before.getLong("generation"), after.getLong("generation"))
    assertFalse(after.getBoolean("tun"))
  }

  /** 在隔离模拟器用系统组件宿主点击三个模式，核对按钮状态、内核模式及实际渲染的节点标题。 */
  @Test fun widgetModeButtonsKeepSelectedNodeWithRunningVpn() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("widgetVpn") == "true")
    NodexRuntime.ensureInitialized(context)
    assumeTrue(NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).optString("state") == "stopped")
    assumeTrue(VpnService.prepare(context) == null)
    val manager = AppWidgetManager.getInstance(context)
    val provider = ComponentName(context, NodexMediumWidget::class.java)
    val host = AppWidgetHost(context, 7701)
    val id = host.allocateAppWidgetId()
    val config = """
      proxies:
        - {name: Widget Singapore, type: socks5, server: 127.0.0.1, port: 9}
      proxy-groups:
        - {name: Widget group, type: select, proxies: [Widget Singapore]}
      rules:
        - MATCH,Widget group
    """.trimIndent()
    var started = false
    try {
      check(manager.bindAppWidgetIdIfAllowed(id, provider)) { "请在测试模拟器向 com.nodex 授予 appwidget grantbind" }
      resumeMainActivity()
      lateinit var view: AppWidgetHostView
      instrumentation.runOnMainSync {
        host.startListening()
        view = host.createView(context, id, manager.getAppWidgetInfo(id))
      }
      service("start", JSONObject().put("config", config).put("revision", "widget-instrumentation").put("mode", "rule"))
      started = true
      NodexRuntime.requireOk(Mobile.invoke("core.select", """{"group":"GLOBAL","name":"DIRECT"}"""))
      val buttons = mapOf("rule" to R.id.widget_rule, "global" to R.id.widget_global, "direct" to R.id.widget_direct)
      fun awaitMode(mode: String) {
        val deadline = SystemClock.elapsedRealtime() + 15_000
        var title = ""
        while (SystemClock.elapsedRealtime() < deadline) {
          var buttonsReady = false
          instrumentation.runOnMainSync {
            title = view.findViewById<TextView>(R.id.widget_node)?.text.toString()
            buttonsReady = buttons.all { (name, id) -> view.findViewById<TextView>(id)?.isEnabled == (name != mode) }
          }
          if (buttonsReady && title == "Widget Singapore") {
            assertEquals(mode, NodexRuntime.requireOk(Mobile.invoke("core.widgetSnapshot", "{}")).getString("mode"))
            return
          }
          SystemClock.sleep(100)
        }
        fail("模式 $mode 的小组件没有显示当前节点，标题为 $title")
      }
      awaitMode("rule")
      for (mode in listOf("global", "direct", "rule")) {
        instrumentation.runOnMainSync { assertTrue(view.findViewById<TextView>(buttons.getValue(mode)).performClick()) }
        awaitMode(mode)
      }
    } finally {
      instrumentation.runOnMainSync { host.stopListening() }
      host.deleteHost()
      if (started) service("stop")
    }
  }

  /** 仅在隔离模拟器运行。核对 Android 真正安装的网卡、IPv6 路由和切换后的 NetworkAgent。 */
  @Test fun vpnFollowsEffectiveIPv6AcrossProfiles() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("ipv6Vpn") == "true")
    NodexRuntime.ensureInitialized(context)
    assumeTrue(NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).getString("state") == "stopped")
    assumeTrue(VpnService.prepare(context) == null)
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
    assumeTrue("测试前系统不能有活动的 VPN", awaitNoVpn(connectivity))
    resumeMainActivity()
    fun connect(ipv6: Boolean, dns6: Boolean, revision: String, oldRevision: String? = null): Network {
      val config = "ipv6: $ipv6\ndns: {ipv6: $dns6}\nrules: ['MATCH,DIRECT']\n"
      val request = JSONObject().put("config", config).put("revision", revision).put("confirmReconnect", true)
      if (oldRevision != null) request.put("refreshRevision", oldRevision).put("switchProfile", true)
      assertTrue(service("start", request).getBoolean("tun"))
      val network = checkNotNull(connectivity.activeNetwork)
      val properties = checkNotNull(connectivity.getLinkProperties(network))
      val routes = includedVpnRoutes()
      assertTrue(VpnNetworkReady.matches(connectivity.getNetworkCapabilities(network), properties, routes))
      assertEquals(ipv6, routes.includesIPv6())
      assertEquals(ipv6, properties.linkAddresses.any { it.address == vpnAddressV6 })
      assertTrue(properties.routes.any { it.matches(InetAddress.getByName("1.1.1.1")) })
      return network
    }
    try {
      val v4 = connect(false, false, "ipv4")
      val dual = connect(true, false, "dual", "ipv4")
      assertNotEquals(v4, dual)
      assertNotEquals(dual, connect(false, true, "ipv4-again", "dual"))
      service("stop")
      connect(false, false, "restarted")
    } finally {
      service("stop")
    }
  }

  private data class TunDescriptors(val tun: Int, val event: Int)

  /** 同时统计内核事件和 TUN 描述符，采样时允许其他线程关闭临时套接字。 */
  private fun tunDescriptors(): TunDescriptors {
    val entries = checkNotNull(File("/proc/self/fd").list()) { "无法读取进程文件描述符" }
    val targets = entries.mapNotNull { fd ->
      try { Os.readlink("/proc/self/fd/$fd") } catch (error: android.system.ErrnoException) {
        if (error.errno != android.system.OsConstants.ENOENT) throw error
        null
      }
    }
    return TunDescriptors(
      tun = targets.count { it == "/dev/tun" || it == "/dev/net/tun" },
      event = targets.count { it == "anon_inode:[eventfd]" }
    )
  }

  /** 在隔离模拟器中检查 TUN 重复启停后是否存在停止信号描述符泄漏。 */
  @Test fun repeatedVpnStopsReleaseTunAndEventDescriptors() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("fdVpn") == "true")
    NodexRuntime.ensureInitialized(context)
    assumeTrue(NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).getString("state") == "stopped")
    assumeTrue(VpnService.prepare(context) == null)
    resumeMainActivity()
    val config = "rules: ['MATCH,DIRECT']"
    fun cycle(index: Int): Int {
      val started = service("start", JSONObject().put("config", config).put("revision", "fd-test-$index").put("mode", "rule"))
      assertTrue(started.getBoolean("tun"))
      val active = tunDescriptors()
      assertTrue("第 $index 轮未持有真实 TUN", active.tun > 0)
      service("stop")
      awaitCoreState("stopped", false)
      val stopped = tunDescriptors()
      Log.i("NodexTunFd", "cycle=$index active=$active stopped=$stopped")
      assertEquals("第 $index 轮仍持有 TUN", 0, stopped.tun)
      return stopped.event
    }
    try {
      // 预热常驻工作线程后，在同一进程中重复启停并比较事件数量。
      val baseline = cycle(0)
      assertTrue("未能观测 eventfd", baseline > 0)
      val counts = (1..20).map { cycle(it) }
      // 前台通知和界面线程也使用 eventfd，允许瞬时变化，最终必须回到基线。
      val deadline = SystemClock.elapsedRealtime() + 5_000
      var remaining = tunDescriptors()
      while (remaining.event > baseline && SystemClock.elapsedRealtime() < deadline) {
        SystemClock.sleep(100)
        remaining = tunDescriptors()
      }
      assertTrue("启停后 eventfd 未回收，基线 $baseline，逐轮 $counts，最终 $remaining", remaining.event <= baseline)
    } finally {
      service("stop")
    }
  }

  @Test fun realVpnTunSurvivesModeAndUiObservation() {
    NodexRuntime.ensureInitialized(context)
    val initial = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assumeTrue("已有用户连接时不执行侵入式启动测试", initial.optString("state") == "stopped")
    assumeTrue("请先在测试模拟器为 com.nodex 授予系统 VPN 权限", VpnService.prepare(context) == null)
    resumeMainActivity()
    val config = """
      proxies:
        - {name: Instrumentation, type: ss, server: 127.0.0.1, port: 9, cipher: aes-128-gcm, password: test-only}
      proxy-groups:
        - {name: Proxy, type: select, proxies: [Instrumentation]}
      rules:
        - IP-CIDR,10.0.0.0/8,REJECT,no-resolve
        - MATCH,DIRECT
      hosts:
        nodex-probe.invalid: 10.0.2.2
      dns:
        enable: true
        use-hosts: true
    """.trimIndent()
    try {
      val started = service("start", JSONObject().put("config", config).put("revision", "instrumentation-only"))
      assertEquals("running", started.getString("state"))
      assertTrue("必须真实持有系统 TUN", started.getBoolean("tun"))
      assertNotNull("成功连接后必须记录后台恢复所需的配置", NodexVpnRecovery(context).read())
      val generation = started.getLong("generation")
      val connectivity = context.getSystemService(ConnectivityManager::class.java)
      val defaultNetwork = connectivity.activeNetwork
      assertTrue("连接 Promise 成功时，本 UID 的默认网络必须已经交给 VPN", connectivity.getNetworkCapabilities(defaultNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true)
      val links = connectivity.getLinkProperties(defaultNetwork)!!
      assertTrue("连接 Promise 成功时，自有 DNS 和双栈路由必须已就绪", VpnNetworkReady.matches(connectivity.getNetworkCapabilities(defaultNetwork), links, includedVpnRoutes()))
      val installed = links.routes
      for (ip in listOf("10.0.2.2", "10.10.1.2", "192.168.1.1", "172.16.0.1", "127.0.0.1", "fd12::1")) {
        assertFalse("系统 VPN 路由接管了局域网 $ip", installed.any { it.matches(InetAddress.getByName(ip)) })
      }
      for (ip in listOf("1.1.1.1", "2606:4700:4700::1111", "198.18.0.2", "fdfe:dcba:9876::2")) {
        assertTrue("系统 VPN 缺少公网或隧道服务路由 $ip", installed.any { it.matches(InetAddress.getByName(ip)) })
      }
      val refreshed = service("start", JSONObject().put("config", config).put("revision", "identical-content-new-revision").put("confirmReconnect", true))
      assertEquals("订阅仅 revision 变化时留在原代次", generation, refreshed.getLong("generation"))
      assertEquals("订阅仅 revision 变化时保留原系统 TUN", defaultNetwork, connectivity.activeNetwork)
      val physicalDns = PhysicalDns.read(context)
      assertFalse("物理 DNS 不能读取 VPN 的劫持地址", physicalDns.any {it == "198.18.0.2" || it.startsWith("fdfe:dcba:9876:", ignoreCase = true)})
      NodexRuntime.requireOk(Mobile.invoke("core.mode", "{\"mode\":\"direct\"}"))
      repeat(5) {
        val snapshot = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
        assertEquals(generation, snapshot.getLong("generation"))
        assertTrue(snapshot.getBoolean("tun"))
        assertEquals("running", snapshot.getString("state"))
      }
      pressHomeAndWait()
      val background = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
      assertEquals("后台保留同一代核心", generation, background.getLong("generation"))
      assertEquals("后台内核仍在运行", "running", background.getString("state"))
      assertTrue("切后台后 VPN 仍然接管", background.getBoolean("tun"))
      assertEquals("退到后台不会重新建立系统 VPN", defaultNetwork, connectivity.activeNetwork)
      // 监听范围切换仅重启 Go 内核，VpnService、系统网络及授权应保持有效。
      val originalLan = started.getBoolean("allowLan")
      for ((index, enabled) in listOf(!originalLan, originalLan).withIndex()) {
        val updated = NodexRuntime.requireOk(Mobile.invoke("core.lan", JSONObject().put("enabled", enabled).toString()))
        assertEquals(enabled, updated.getBoolean("allowLan"))
        assertEquals(generation + index + 1, updated.getLong("generation"))
        assertEquals("direct", updated.getString("mode"))
        assertTrue(updated.getBoolean("tun"))
        assertEquals(defaultNetwork, connectivity.activeNetwork)
      }
      // 域名仍由隧道 DNS 解析，解析后的 10.0.2.2 走模拟器局域网到宿主 HTTP。
      val probePort = InstrumentationRegistry.getArguments().getString("probePort")?.toIntOrNull()
      if (probePort != null) {
        // 即使代理规则显式拒绝这个目的网段，系统直连的 HTTP 请求仍须成功。
        NodexRuntime.requireOk(Mobile.invoke("core.mode", """{"mode":"rule"}"""))
        val activeNetwork = connectivity.activeNetwork
        val networkState = "active=$activeNetwork:${connectivity.getNetworkCapabilities(activeNetwork)}:" +
          "${connectivity.getLinkProperties(activeNetwork)}; vpn=" + connectivity.allNetworks.filter {network ->
            connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
          }.map {network -> "$network:${connectivity.getLinkProperties(network)}"}
        android.util.Log.i("NodexNativeTest", "probe network=$networkState")
        val response = try {
          Socket().use { socket ->
            socket.connect(InetSocketAddress("nodex-probe.invalid", probePort), 10_000)
            socket.soTimeout = 10_000
            socket.getOutputStream().write("GET /probe HTTP/1.0\r\nHost: nodex-probe.invalid\r\n\r\n".toByteArray(Charsets.US_ASCII))
            socket.getInputStream().bufferedReader().readText()
          }
        } catch (error: Exception) {
          // DNS 故障诊断仅输出固定测试域名及对应配置。
          throw AssertionError("探针数据链路失败；physicalDns=$physicalDns；network=$networkState；query=" +
            Mobile.invoke("dns.query", "{\"domain\":\"nodex-probe.invalid\",\"type\":\"A\"}") +
            "；records=" + Mobile.invoke("dns.records", "{}") + "；logs=" + Mobile.invoke("logs.get", "{}"), error)
        }
        assertTrue("应能通过局域网直连探针：${response.take(600)}", response.contains("nodex-tun-probe-v1"))
      }
    } finally {service("stop")}
    val stopped = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assertEquals("stopped", stopped.getString("state"))
    assertFalse(stopped.getBoolean("tun"))
    assertNull("手动断开后不应继续恢复 VPN", NodexVpnRecovery(context).read())
  }

  /** 两棵仅有一个索引节点的 MaxMind 测试树分别将 IPv4 地址映射到不同 ASN。 */
  private fun asnFixture(number: Int): ByteArray = java.io.ByteArrayOutputStream().apply {
    fun text(value: String) { write(0x40 + value.length); write(value.toByteArray(Charsets.US_ASCII)) }
    write(byteArrayOf(0, 0, 17, 0, 0, 17)); write(ByteArray(16))
    write(0xe1); text("autonomous_system_number"); write(0xc2); write(number ushr 8); write(number)
    write(byteArrayOf(0xab.toByte(), 0xcd.toByte(), 0xef.toByte())); write("MaxMind.com".toByteArray(Charsets.US_ASCII))
    write(0xe6)
    for ((key, v) in mapOf("node_count" to 1, "record_size" to 24, "ip_version" to 4, "binary_format_major_version" to 2, "binary_format_minor_version" to 0)) {
      text(key); write(0xa1); write(v)
    }
    text("database_type"); text("GeoLite2-ASN")
  }.toByteArray()

  @Test fun activeGeoUpdateKeepsAndroidVPN() {
    NodexRuntime.ensureInitialized(context)
    assumeTrue(NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).optString("state") == "stopped")
    assumeTrue(VpnService.prepare(context) == null)
    val db = File(context.filesDir, "mihomo/ASN.mmdb")
    // 首次初始化可能已经解包内置库。仅显式指定的隔离模拟器可暂存原文件，并在失败时原样恢复。
    val backup = File(db.parentFile, "ASN.mmdb.instrumentation")
    check(!backup.exists()) { "上次测试未完成，请先恢复原始 ASN 数据库" }
    val hasOriginal = db.exists()
    if (hasOriginal) {
      assumeTrue("保留已有数据库", InstrumentationRegistry.getArguments().getString("geoVpn") == "true")
      check(db.isFile && db.renameTo(backup)) { "无法暂存原始 ASN 数据库" }
    }
    try {
      verifyActiveGeoUpdate(db)
    } finally {
      if (hasOriginal) check(backup.renameTo(db)) { "无法恢复原始 ASN 数据库" }
      else if (db.exists()) check(db.delete()) { "未能清理测试 ASN 数据库" }
    }
  }

  private fun verifyActiveGeoUpdate(db: File) {
    val old = asnFixture(64512)
    val next = asnFixture(64513)
    resumeMainActivity()
    ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { server ->
      val responder = thread(isDaemon = true, name = "nodex-asn-fixture") {
        runCatching {
          while (!server.isClosed) server.accept().use { socket ->
            socket.soTimeout = 5_000
            val reader = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
            val first = reader.readLine().orEmpty()
            while (!reader.readLine().isNullOrEmpty()) { /* 等待完整的 HTTP 请求头。 */ }
            val data = if (first.contains("/update")) next else "ok".toByteArray()
            socket.getOutputStream().apply {
              write("HTTP/1.1 200 OK\r\nContent-Length: ${data.size}\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
              write(data); flush()
            }
          }
        }
      }
      val url = "http://127.0.0.1:${server.localPort}"
      val config = "geox-url: {asn: '$url/update'}\nproxies: [{name: Test, type: socks5, server: 127.0.0.1, port: 9}]\nrules: ['IP-ASN,64513,REJECT', 'MATCH,DIRECT']"
      var started = false
      try {
        db.writeBytes(old)
        // 进程会复用路由模式，规则命中测试需显式选择规则模式。
        val snapshot = service("start", JSONObject().put("config", config).put("revision", "asn-update-test").put("mode", "rule"))
        started = true
        assertEquals("rule", snapshot.getString("mode"))
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        val network = connectivity.activeNetwork
        val port = snapshot.getInt("port")
        // 通过 Mihomo HTTP 代理的放行与拒绝结果验证路由使用的数据库。
        fun throughCore(): Boolean = runCatching {
          Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 4_000
            socket.getOutputStream().write("GET $url/probe HTTP/1.1\r\nHost: 127.0.0.1:${server.localPort}\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
            socket.getInputStream().bufferedReader().readLine().orEmpty().contains(" 200 ")
          }
        }.getOrDefault(false)
        assertTrue("旧 ASN 规则应当放行", throughCore())
        val updated = NodexRuntime.requireOk(Mobile.invoke("resources.update", "{\"id\":\"geo:ASN\"}"))
        val after = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
        assertEquals(snapshot.getLong("generation") + 1, updated.getLong("reloadedGeneration"))
        assertEquals(updated.getLong("reloadedGeneration"), after.getLong("generation"))
        assertEquals("asn-update-test", after.getString("revision"))
        assertTrue(after.getBoolean("tun"))
        assertEquals(network, connectivity.activeNetwork)
        assertArrayEquals(next, db.readBytes())
        assertFalse("新 ASN 规则应该拒绝同一目标", throughCore())
        NodexRuntime.requireOk(Mobile.invoke("core.mode", "{\"mode\":\"direct\"}"))
        assertTrue("直连应能继续访问同一目标", throughCore())
      } finally {
        try { if (started) service("stop") } finally {
          server.close(); responder.join(1_000)
        }
      }
    }
  }

  @Test fun systemVpnRevokeCallbackDuringResourceUpdateReleasesVpn() {
    NodexRuntime.ensureInitialized(context)
    assumeTrue("保留已有用户连接", NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).optString("state") == "stopped")
    assumeTrue("需要测试模拟器的 VPN 授权", VpnService.prepare(context) == null)
    resumeMainActivity()
    val blockUpdate = AtomicBoolean()
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val updateDone = CountDownLatch(1)
    ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).use { server ->
      val responder = thread(isDaemon = true, name = "nodex-resource-fixture") {
        try {
          while (!server.isClosed) {
            server.accept().use { socket ->
              socket.soTimeout = 5_000
              val reader = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
              while (!reader.readLine().isNullOrEmpty()) { /* 消费真实 provider 请求头。 */ }
              if (blockUpdate.get()) {
                entered.countDown()
                release.await(15, TimeUnit.SECONDS)
              }
              val content = "proxies: [{name: Fixture, type: socks5, server: 127.0.0.1, port: 9}]\n"
              socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Length: ${content.length}\r\nConnection: close\r\n\r\n" + content).toByteArray(Charsets.US_ASCII))
            }
          }
        } catch (error: java.net.SocketException) { if (!server.isClosed) throw error }
      }
      try {
        val config = "proxy-providers: {AndroidFixture: {type: http, url: 'http://127.0.0.1:${server.localPort}/resource', interval: 0}}\n" +
          "proxy-groups: [{name: Pick, type: select, use: [AndroidFixture]}]\nrules: ['MATCH,DIRECT']"
        assertTrue(service("start", JSONObject().put("config", config).put("revision", "android-resource-test")).getBoolean("tun"))
        blockUpdate.set(true)
        thread(isDaemon = true, name = "nodex-resource-update") {
          try {Mobile.invoke("resources.update", "{\"id\":\"proxy:AndroidFixture\"}")} finally {updateDone.countDown()}
        }
        assertTrue("手动资源更新没有到达本机上游", entered.await(5, TimeUnit.SECONDS))
        revokeThroughVpnServiceBinder()
        // 撤权先释放系统 TUN 并标记正在停止，等待未完成的资源操作结束后才进入 stopped。
        awaitCoreState("stopping", false)
        release.countDown()
        assertTrue("资源更新未结束", updateDone.await(5, TimeUnit.SECONDS))
        awaitCoreState("stopped", false)
      } finally {
        release.countDown()
        server.close()
        responder.join(1_000)
        if (NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}")).optString("state") != "stopped") {
          updateDone.await(3, TimeUnit.SECONDS)
          service("stop")
        }
      }
    }
  }

  /** Android 还绑定着正在接管网络的 VPN，普通 stopService 不会触发撤权回调。
   * 经 VpnService.onBind 返回的系统 Binder 发出 AOSP 的撤权通知，测试真实服务和 TUN。
   */
  private fun revokeThroughVpnServiceBinder() {
    val connected = CountDownLatch(1)
    var binder: IBinder? = null
    val connection = object : ServiceConnection {
      override fun onServiceConnected(name: ComponentName, service: IBinder) {
        binder = service
        connected.countDown()
      }
      override fun onServiceDisconnected(name: ComponentName) {}
    }
    val intent = Intent(context, NodexVpnService::class.java).setAction(VpnService.SERVICE_INTERFACE)
    assertTrue(context.bindService(intent, connection, Context.BIND_AUTO_CREATE))
    try {
      assertTrue("VpnService 的系统 Binder 未连接", connected.await(3, TimeUnit.SECONDS))
      val data = Parcel.obtain()
      try {assertTrue(checkNotNull(binder).transact(IBinder.LAST_CALL_TRANSACTION, data, null, 0))}
      finally {data.recycle()}
    } finally {context.unbindService(connection)}
  }

  private fun awaitCoreState(state: String, tun: Boolean) {
    val deadline = SystemClock.elapsedRealtime() + 6_000
    do {
      val snapshot = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
      if (snapshot.optString("state") == state && snapshot.optBoolean("tun") == tun) return
      SystemClock.sleep(50)
    } while (SystemClock.elapsedRealtime() < deadline)
    fail("内核未进入预期状态 state=$state tun=$tun")
  }
}
