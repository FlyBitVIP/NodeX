package com.nodex

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/** 使用 Android Keystore 生成旧格式测试密文，验证配置迁移和读写。 */
@RunWith(AndroidJUnit4::class)
class SecureStoreCompatibilityTest {
  @Test fun legacyLargeSubscriptionSurvivesMigrationAndRepeatedSelectionWrites() = withLegacyStore { directory, alias, keyStore, key ->
    // 大订阅用于模拟节点切换时的全量状态写入。
    val config = "proxies: []\nrules: []\n# 测试订阅内容\n# " + "0123456789abcdef".repeat(140_000)
    val original = clientState(config, "节点 A")
    val primary = stateFile(directory, clientStateName)
    writeLegacy(primary, clientStateName, original, key)
    assertTrue("旧版密文必须超过 2 MiB，实际 ${primary.length()} 字节", primary.length() > 2L * 1024 * 1024)
    val unrelated = stateFile(directory, "service-settings")
    writeLegacy(unrelated, "service-settings", JSONObject().put("enabled", true), key)
    val unrelatedBytes = unrelated.readBytes()

    var store = SecureStore(directory, alias)
    assertClientState(store, config, "节点 A")
    assertEquals(original.toString(), primary.readText())
    for (index in 1..5) {
      val selection = "节点 $index"
      store.set(clientStateName, clientState(config, selection))
      assertEquals(clientState(config, selection).toString(), primary.readText())
      store = SecureStore(directory, alias)
      assertClientState(store, config, selection)
    }
    assertTrue(keyStore.containsAlias(alias))
    assertArrayEquals("迁移一个记录不能改写同一密钥下的其他记录", unrelatedBytes, unrelated.readBytes())
    assertTrue((store.get("service-settings") as JSONObject).getBoolean("enabled"))
    assertTrue(JSONObject(unrelated.readText()).getBoolean("enabled"))
  }

  @Test fun wrappedKeyMigrationValidatesGcmAndReopensWithoutKeystore() = withLegacyStore { directory, alias, keyStore, key ->
    val primary = stateFile(directory, clientStateName)
    val valid = clientState("rules: []", "节点 A")
    val dataKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    val wrapper = Cipher.getInstance("AES/GCM/NoPadding")
    wrapper.init(Cipher.ENCRYPT_MODE, key)
    wrapper.updateAAD("nodex-state:v2:key\u0000$clientStateName".toByteArray())
    val wrapped = byteArrayOf(2) + wrapper.iv + wrapper.doFinal(dataKey.encoded)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, dataKey)
    cipher.updateAAD("nodex-state:v2:payload\u0000$clientStateName".toByteArray())
    cipher.updateAAD(wrapped)
    val original = wrapped + cipher.iv + cipher.doFinal(valid.toString().toByteArray())
    val tampered = original.copyOf().apply { this[lastIndex] = (last().toInt() xor 1).toByte() }
    primary.writeBytes(tampered)
    val store = SecureStore(directory, alias)
    assertStorageError("STORAGE_DECRYPT_FAILED") { store.set(clientStateName, JSONObject()) }
    assertArrayEquals(tampered, primary.readBytes())
    primary.writeBytes(original)
    assertClientState(store, "rules: []", "节点 A")
    assertEquals(valid.toString(), primary.readText())
    keyStore.deleteEntry(alias)
    assertClientState(SecureStore(directory, alias), "rules: []", "节点 A")
  }

  @Test fun missingLegacyKeyKeepsExistingSubscriptionAndBlocksReplacement() = withLegacyStore { directory, alias, keyStore, key ->
    val primary = stateFile(directory, clientStateName)
    writeLegacy(primary, clientStateName, clientState("rules: []", "节点 A"), key)
    val ciphertext = primary.readBytes()
    val opened = SecureStore(directory, alias)
    keyStore.deleteEntry(alias)

    assertStorageError("STORAGE_KEY_UNAVAILABLE") { opened.set(clientStateName, JSONObject()) }
    // 旧系统中断写入可能只留下 .bak。恢复文件后仍须识别真实的旧密文，不能被新 JSON 覆盖。
    val backup = File(directory, primary.name + ".bak")
    assertTrue(primary.renameTo(backup))
    val reopened = SecureStore(directory, alias)
    assertStorageError("STORAGE_KEY_UNAVAILABLE") { reopened.get(clientStateName) }
    assertFalse(backup.exists())
    assertArrayEquals(ciphertext, primary.readBytes())
    assertStorageError("STORAGE_KEY_UNAVAILABLE") { reopened.set(clientStateName, JSONObject()) }
    reopened.set("new-preferences", JSONObject())
    assertEquals("{}", stateFile(directory, "new-preferences").readText())
    assertFalse(keyStore.containsAlias(alias))
    assertArrayEquals(ciphertext, primary.readBytes())
  }

  @Test fun legacyCiphertextWithMissingMiddleCannotBeOverwritten() = withLegacyStore { directory, alias, _, key ->
    val primary = stateFile(directory, clientStateName)
    writeLegacy(primary, clientStateName, clientState("# " + "text".repeat(100_000), "节点 A"), key)
    val complete = primary.readBytes()
    // 旧系统可能丢掉密文的中间块，但保留按完整明文生成的标签。
    val truncated = complete.copyOfRange(0, 64 * 1024) + complete.copyOfRange(128 * 1024, complete.size)
    primary.writeBytes(truncated)
    val reopened = SecureStore(directory, alias)
    assertStorageError("STORAGE_DECRYPT_FAILED") { reopened.get(clientStateName) }
    assertStorageError("STORAGE_DECRYPT_FAILED") { reopened.set(clientStateName, JSONObject()) }
    assertArrayEquals(truncated, primary.readBytes())
  }

  @Test fun confirmedRecoveryPreservesOriginalBytesAndReadableSiblings() = withLegacyStore { directory, alias, keyStore, key ->
    val primary = stateFile(directory, clientStateName)
    val oldConfig = JSONObject().put("version", 999).put("profiles", JSONArray().put("旧订阅"))
    writeLegacy(primary, clientStateName, oldConfig, key)
    writeLegacy(stateFile(directory, "service-settings"), "service-settings", JSONObject().put("enabled", true), key)
    val store = SecureStore(directory, alias)
    assertEquals(999, (store.get(clientStateName) as JSONObject).getInt("version"))
    val original = primary.readBytes()

    val archive = File(store.recover(clientStateName, clientState("rules: []", "新节点")))
    assertArrayEquals(original, stateFile(archive, clientStateName).readBytes())
    assertEquals(oldConfig.toString(), SecureStore(archive, alias).get(clientStateName).toString())
    assertClientState(SecureStore(directory, alias), "rules: []", "新节点")
    assertEquals(true, (store.get("service-settings") as JSONObject).getBoolean("enabled"))
    assertTrue(keyStore.containsAlias(alias))

    val damaged = primary.readBytes().apply { this[lastIndex] = (last().toInt() xor 1).toByte() }
    primary.writeBytes(damaged)
    assertStorageError("STORAGE_CORRUPT") { store.get(clientStateName) }
    val damagedArchive = File(store.recover(clientStateName, JSONObject().put("version", 1)))
    assertArrayEquals(damaged, stateFile(damagedArchive, clientStateName).readBytes())
    assertEquals(1, (SecureStore(directory, alias).get(clientStateName) as JSONObject).getInt("version"))
  }

  @Test fun lostKeyRecoveryOnlyTouchesRequestedRecord() = withLegacyStore { directory, alias, keyStore, key ->
    val sibling = "service-settings"
    writeLegacy(stateFile(directory, clientStateName), clientStateName, clientState("rules: []", "旧节点"), key)
    writeLegacy(stateFile(directory, sibling), sibling, JSONObject().put("enabled", true), key)
    val oldClient = stateFile(directory, clientStateName).readBytes()
    val oldSettings = stateFile(directory, sibling).readBytes()
    keyStore.deleteEntry(alias)
    val store = SecureStore(directory, alias)
    assertStorageError("STORAGE_KEY_UNAVAILABLE") { store.get(clientStateName) }

    val locked = SecureStore(directory, alias) { false }
    assertStorageError("STORAGE_CRYPTO_UNAVAILABLE") { locked.recover(clientStateName, JSONObject()) }
    assertArrayEquals(oldClient, stateFile(directory, clientStateName).readBytes())
    assertArrayEquals(oldSettings, stateFile(directory, sibling).readBytes())
    assertFalse(keyStore.containsAlias(alias))

    val archive = File(store.recover(clientStateName, clientState("rules: []", "新节点")))
    assertArrayEquals(oldClient, stateFile(archive, clientStateName).readBytes())
    assertArrayEquals(oldSettings, stateFile(directory, sibling).readBytes())
    assertFalse(keyStore.containsAlias(alias))
    val reopened = SecureStore(directory, alias)
    assertClientState(reopened, "rules: []", "新节点")
    assertStorageError("STORAGE_KEY_UNAVAILABLE") { reopened.get(sibling) }
    reopened.recover(sibling, JSONObject())
    reopened.set(sibling, JSONObject().put("enabled", false))
    assertFalse((SecureStore(directory, alias).get(sibling) as JSONObject).getBoolean("enabled"))
  }

  @Test fun interruptionOfLostKeyRecoveryRestoresOriginalArchive() = withLegacyStore { directory, alias, keyStore, key ->
    val primary = stateFile(directory, clientStateName)
    writeLegacy(primary, clientStateName, clientState("rules: []", "旧节点"), key)
    val oldClient = primary.readBytes()
    keyStore.deleteEntry(alias)
    // 模拟进程退出发生在新状态已写入、旧备份尚未提交的窗口内。
    val archiveRoot = File(directory.parentFile, "${directory.name}-backups").apply { assertTrue(mkdir()) }
    val pendingArchive = File(archiveRoot, "pending-key-recovery")
    assertTrue(directory.renameTo(pendingArchive))
    val replacement = File(directory.parentFile, "replacement")
    SecureStore(replacement, alias).set(clientStateName, JSONObject().put("version", 1))
    assertTrue(replacement.renameTo(directory))

    val reopened = SecureStore(directory, alias)
    assertStorageError("STORAGE_KEY_UNAVAILABLE") { reopened.get(clientStateName) }
    assertFalse(pendingArchive.exists())
    assertFalse(keyStore.containsAlias(alias))
    assertArrayEquals(oldClient, primary.readBytes())
  }

  private fun withLegacyStore(test: (File, String, KeyStore, SecretKey) -> Unit) {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val alias = "nodex.secure-store-test-" + UUID.randomUUID()
    val root = File(context.cacheDir, alias)
    val directory = File(root, "state")
    assertTrue(directory.mkdirs())
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    try {
      val key = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
          .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
          .setRandomizedEncryptionRequired(true)
          .setKeySize(256)
          .build())
        generateKey()
      }
      test(directory, alias, keyStore, key)
    } finally {
      keyStore.deleteEntry(alias)
      root.deleteRecursively()
    }
  }

  private fun writeLegacy(file: File, name: String, value: JSONObject, key: SecretKey) {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key)
    cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
    val plaintext = value.toString().toByteArray(Charsets.UTF_8)
    val output = ByteArrayOutputStream(plaintext.size + 16)
    // 用旧文件格式保存一份完整的密文，避免旧系统单次调用本身截断测试数据。
    val chunk = 32 * 1024
    for (offset in plaintext.indices step chunk) {
      cipher.update(plaintext, offset, minOf(chunk, plaintext.size - offset))?.let { output.write(it) }
    }
    output.write(cipher.doFinal())
    assertEquals("旧版 Keystore 输出必须包含完整密文和标签", plaintext.size + 16, output.size())
    file.writeBytes(byteArrayOf(1) + cipher.iv + output.toByteArray())
  }

  private fun stateFile(directory: File, name: String): File {
    val digest = MessageDigest.getInstance("SHA-256").digest(name.toByteArray(Charsets.UTF_8))
    return File(directory, digest.joinToString("") { "%02x".format(it.toInt() and 255) } + ".bin")
  }

  private fun clientState(config: String, selection: String) = JSONObject()
    .put("version", 1)
    .put("profiles", JSONArray().put(JSONObject().put("id", "fixture").put("name", "旧订阅").put("config", config)))
    .put("profileSelections", JSONObject().put("fixture", JSONObject().put("PROXY", selection)))

  private fun assertClientState(store: SecureStore, config: String, selection: String) {
    val state = store.get(clientStateName) as JSONObject
    val profile = state.getJSONArray("profiles").getJSONObject(0)
    assertEquals("旧订阅", profile.getString("name"))
    assertTrue("订阅配置不应在保存节点时被替换", profile.getString("config") == config)
    assertEquals(selection, state.getJSONObject("profileSelections").getJSONObject("fixture").getString("PROXY"))
  }

  private fun assertStorageError(code: String, action: () -> Unit) {
    try {
      action()
      fail("应拒绝无法验证的本地状态")
    } catch (error: BridgeFailure) {
      assertEquals(code, error.code)
    }
  }

  private companion object {
    const val clientStateName = "nodex.client.v1"
  }
}
