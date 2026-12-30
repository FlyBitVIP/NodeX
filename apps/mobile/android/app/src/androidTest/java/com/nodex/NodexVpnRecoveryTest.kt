package com.nodex

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.KeyStore
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class NodexVpnRecoveryTest {
  @Test fun selectionUsesSeparateEncryptedRecordBoundToSession() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val alias = "nodex.test.vpn-" + UUID.randomUUID()
    val directory = File(context.cacheDir, alias)
    val store = SecureStore(directory, alias)
    val recovery = NodexVpnRecovery(store)
    val start = JSONObject().put("profileId", "test").put("revision", "v1")
      .put("config", "x".repeat(1024 * 1024)).put("mode", "rule")
    val handoff = JSONObject().put("start", start).put("selections", JSONObject())
    val selection = JSONObject().put("profileId", "test").put("revision", "v1").put("mode", "global")
      .put("selections", JSONObject().put("A", "B"))
    try {
      store.set("running-session", handoff)
      assertEquals("rule", recovery.read()!!.getJSONObject("start").getString("mode"))
      assertFalse(recovery.writeSelection(selection))
      recovery.write(handoff)
      val primary = directory.listFiles()!!.single { it.length() > 1024 * 1024 }
      val encrypted = primary.readBytes()
      repeat(100) { index ->
        selection.getJSONObject("selections").put("A", "node-$index")
        assertTrue(recovery.writeSelection(selection))
      }
      assertTrue(encrypted.contentEquals(primary.readBytes()))
      val restored = NodexVpnRecovery(store).read()!!
      assertEquals("global", restored.getJSONObject("start").getString("mode"))
      assertEquals("node-99", restored.getJSONObject("selections").getString("A"))
      assertFalse(recovery.writeSelection(JSONObject(selection.toString()).put("revision", "v2")))
      // 模拟系统在同版本新基线落盘与旧选择清理之间终止进程。
      val obsolete = store.get("running-selection")!!
      recovery.write(handoff)
      store.set("running-selection", obsolete)
      assertEquals("rule", NodexVpnRecovery(store).read()!!.getJSONObject("start").getString("mode"))
      recovery.clear()
      assertNull(NodexVpnRecovery(store).read())
      assertNull(store.get("running-selection"))
    } finally {
      directory.deleteRecursively()
      KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(alias) }
    }
  }
}
