package com.nodex

import android.content.Context
import android.os.UserManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.LruCache
import androidx.core.util.AtomicFile
import org.json.JSONTokener
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.ProviderException
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.locks.ReentrantReadWriteLock
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.read
import kotlin.concurrent.write

/** 用户配置以 JSON 存在应用私有目录，旧密文首次读取后原子迁移。HTTPS 调试私钥单独保护。 */
internal class SecureStore(private val directory: File, private val alias: String, private val unlocked: () -> Boolean = {true}) {
  constructor(context: Context) : this(File(context.filesDir, "secure-state"), "nodex.local-state.v1",
    { context.getSystemService(UserManager::class.java)?.isUserUnlocked == true })

  private val protectPrivateKey = alias == "nodex.https-debug.v1"
  private val directoryLock = directoryLocks[directory.hashCode() and (directoryLocks.size - 1)]
  private val backupRoot = File(directory.parentFile, "${directory.name}-backups")
  private val pendingArchive = File(backupRoot, "pending-key-recovery")
  // 只记经鉴权的密文摘要和成功写入的摘要，不缓存订阅明文或数据密钥。
  private val authenticated = LruCache<String, ByteArray>(8)

  private fun key(create: Boolean): SecretKey = synchronized(keyLock) {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(alias, null) as? SecretKey)?.let { return@synchronized it }
    // 多条状态记录共用密钥。即使当前记录尚不存在，也不能给已有密文生成替代密钥。
    val hasEncryptedState = create && (directory.list()?.any {
      it.endsWith(".bin") || it.endsWith(".bin.bak") || it.endsWith(".bin.new")
    } ?: throw readFailure())
    if (!create || hasEncryptedState || store.containsAlias(alias)) {
      throw BridgeFailure("STORAGE_KEY_UNAVAILABLE", "无法读取本地状态密钥，已保留原文件；请勿清除应用数据")
    }
    KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
      init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setRandomizedEncryptionRequired(true)
        .setKeySize(256)
        .build())
    }.generateKey()
  }

  // AtomicFile.openRead() 会清理已有文件旁的 .new；同一个文件在全部桥实例上必须共用锁。
  // 使用固定数量的锁避免陌生存储键无限占用内存，不相关键可以并行读写。
  private fun <T> withFile(name: String, action: (AtomicFile) -> T): T {
    if (name.isBlank() || name.length > 128) throw BridgeFailure("INVALID_STORAGE_KEY", "存储键无效")
    ensureDirectory()
    val hash = MessageDigest.getInstance("SHA-256").digest(name.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it.toInt() and 255) }
    val target = File(directory, "$hash.bin")
    val lock = fileLocks[target.hashCode() and (fileLocks.size - 1)]
    return directoryLock.read { synchronized(lock) { action(AtomicFile(target)) } }
  }

  private fun readFailure() = BridgeFailure("STORAGE_READ_FAILED", "暂时无法读取本地状态，已保留原文件")

  private fun ensureDirectory() {
    if (directory.isDirectory && !pendingArchive.exists()) return
    directoryLock.write {
      if (pendingArchive.exists()) rollbackKeyRecovery()
      if (!directory.isDirectory && !directory.mkdirs()) throw readFailure()
    }
  }

  private fun read(file: AtomicFile): ByteArray? {
    return try {
      // API 24 等旧版在写入期间可能只留下 .bak。openRead 会恢复它，不能先检查主文件就返回空状态。
      file.openRead().use { input ->
        if (input.channel.size() > MAX_PLAIN_BYTES + CURRENT_OVERHEAD) throw BridgeFailure("STORAGE_TOO_LARGE", "本地状态文件超过大小限制")
        input.readBytes()
      }
    } catch (_: FileNotFoundException) {
      val names = directory.list() ?: throw readFailure()
      val base = file.baseFile.name
      if (base in names || "$base.bak" in names) throw readFailure()
      null
    } catch (_: IOException) {
      throw readFailure()
    }
  }

  // 旧版系统的 Keystore 可能短暂拒绝加解密。重建一次 Cipher 重试，认证失败则保持原文件。
  private inline fun <T> keystoreOperation(operation: () -> T): T {
    return try {
      operation()
    } catch (error: Exception) {
      if (error is BadPaddingException || error !is GeneralSecurityException && error !is ProviderException && error !is IOException) throw error
      Thread.sleep(50)
      operation()
    }
  }

  private fun decryptLegacy(name: String, data: ByteArray): ByteArray = keystoreOperation {
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(TAG_BITS, data.copyOfRange(1, LEGACY_DATA_OFFSET)))
    cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
    // Android 7–9 的 Keystore 在一个调用内处理多个分块时可能丢掉中间输出。
    // 沿用原密钥和 AAD 分块解密，最后单独完成认证，通过后才返回明文。
    val plaintext = ByteArray(data.size - LEGACY_OVERHEAD)
    try {
      var offset = LEGACY_DATA_OFFSET
      var written = 0
      while (offset < data.size) {
        val count = minOf(LEGACY_CHUNK_BYTES, data.size - offset)
        written += cipher.update(data, offset, count, plaintext, written)
        offset += count
      }
      written += cipher.doFinal(plaintext, written)
      if (written != plaintext.size) throw BadPaddingException("Incomplete legacy plaintext")
      plaintext
    } catch (error: Exception) {
      plaintext.fill(0)
      throw error
    }
  }

  private fun decryptCurrent(name: String, data: ByteArray): ByteArray {
    val dataKey = keystoreOperation {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(TAG_BITS, data.copyOfRange(1, LEGACY_DATA_OFFSET)))
      cipher.updateAAD(wrapAad(name))
      cipher.doFinal(data.copyOfRange(LEGACY_DATA_OFFSET, WRAPPED_KEY_END))
    }
    return try {
      if (dataKey.size != DATA_KEY_BYTES) throw corruptState()
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(dataKey, KeyProperties.KEY_ALGORITHM_AES),
        GCMParameterSpec(TAG_BITS, data.copyOfRange(WRAPPED_KEY_END, CURRENT_DATA_OFFSET)))
      cipher.updateAAD(payloadAad(name))
      cipher.updateAAD(data, 0, WRAPPED_KEY_END)
      cipher.doFinal(data, CURRENT_DATA_OFFSET, data.size - CURRENT_DATA_OFFSET)
    } finally {
      dataKey.fill(0)
    }
  }

  private fun corruptState() = BridgeFailure("STORAGE_CORRUPT", "本地状态格式损坏，已保留原文件")

  private fun decrypt(name: String, data: ByteArray): ByteArray {
    val overhead = when (data.firstOrNull()?.toInt()) {
      LEGACY_FORMAT -> LEGACY_OVERHEAD
      CURRENT_FORMAT -> CURRENT_OVERHEAD
      else -> throw corruptState()
    }
    if (data.size < overhead) throw corruptState()
    if (data.size - overhead > MAX_PLAIN_BYTES) throw BridgeFailure("STORAGE_TOO_LARGE", "本地状态文件超过大小限制")
    try {
      return if (overhead == LEGACY_OVERHEAD) decryptLegacy(name, data) else decryptCurrent(name, data)
    } catch (error: BridgeFailure) {
      throw error
    } catch (_: BadPaddingException) {
      val message = if (overhead == LEGACY_OVERHEAD) "旧版本保存的状态未通过完整性校验，已保留原文件。请勿清除应用数据"
        else "本地状态未通过完整性校验，已保留原文件。请勿清除应用数据"
      throw BridgeFailure("STORAGE_DECRYPT_FAILED", message)
    } catch (_: Exception) {
      throw BridgeFailure("STORAGE_CRYPTO_UNAVAILABLE", "系统加密服务暂不可用，已保留原文件，请稍后重试")
    }
  }

  private fun sealed(data: ByteArray): Boolean = when (data.firstOrNull()?.toInt()) {
    LEGACY_FORMAT, CURRENT_FORMAT -> true
    else -> false
  }

  // 不把旧记录的解密失败当作空配置。通过认证和 JSON 校验后才允许覆盖原文件。
  private fun parse(bytes: ByteArray): Any {
    if (bytes.size > MAX_PLAIN_BYTES) throw BridgeFailure("STORAGE_TOO_LARGE", "本地配置超过大小限制")
    try {
      val parser = JSONTokener(String(bytes, Charsets.UTF_8))
      val value = parser.nextValue()
      if (parser.nextClean().code != 0) throw corruptState()
      return value
    } catch (_: org.json.JSONException) {
      throw BridgeFailure("STORAGE_CORRUPT", "本地状态内容无效，已保留原文件")
    }
  }

  fun get(name: String): Any? = withFile(name) { file ->
    val data = read(file) ?: return@withFile null
    val encrypted = sealed(data)
    val plain = if (encrypted || protectPrivateKey) decrypt(name, data) else data
    try {
      val parsed = parse(plain)
      if (encrypted && !protectPrivateKey) writeJson(name, file, plain)
      else authenticated.put(name, digest(data))
      parsed
    } finally {
      plain.fill(0)
    }
  }

  private fun writeJson(name: String, file: AtomicFile, bytes: ByteArray) {
    val output = file.startWrite()
    try {
      output.write(bytes)
      file.finishWrite(output)
    } catch (error: Exception) {
      file.failWrite(output)
      throw error
    }
    // AtomicFile 在某些 Android 版本只记录提交失败，回读确认后才更新摘要。
    if (read(file)?.contentEquals(bytes) != true) throw recoveryFailure()
    authenticated.put(name, digest(bytes))
  }

  // 只用于独立的调试私钥存储，普通配置不生成或封装密钥。
  private fun encrypt(name: String, bytes: ByteArray, createKey: Boolean): Pair<ByteArray, ByteArray> {
    val dataKey = ByteArray(DATA_KEY_BYTES).also(random::nextBytes)
    try {
      val wrapped = keystoreOperation {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key(create = createKey))
        cipher.updateAAD(wrapAad(name))
        val ciphertext = cipher.doFinal(dataKey)
        val iv = cipher.iv
        if (iv.size != IV_BYTES || ciphertext.size != DATA_KEY_BYTES + TAG_BYTES) throw GeneralSecurityException("Unexpected wrapped key size")
        byteArrayOf(CURRENT_FORMAT.toByte()) + iv + ciphertext
      }
      val iv = ByteArray(IV_BYTES).also(random::nextBytes)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(dataKey, KeyProperties.KEY_ALGORITHM_AES), GCMParameterSpec(TAG_BITS, iv))
      cipher.updateAAD(payloadAad(name))
      cipher.updateAAD(wrapped)
      val ciphertext = cipher.doFinal(bytes)
      if (ciphertext.size != bytes.size + TAG_BYTES) throw GeneralSecurityException("Incomplete payload ciphertext")
      return (wrapped + iv) to ciphertext
    } catch (error: BridgeFailure) {
      throw error
    } catch (_: Exception) {
      throw BridgeFailure("STORAGE_CRYPTO_UNAVAILABLE", "系统加密服务暂不可用，已保留原文件，请稍后重试")
    } finally {
      dataKey.fill(0)
    }
  }

  private fun writeEncrypted(name: String, file: AtomicFile, bytes: ByteArray, createKey: Boolean): ByteArray {
    val (header, encrypted) = encrypt(name, bytes, createKey)
    val output = file.startWrite()
    try {
      output.write(header)
      output.write(encrypted)
      file.finishWrite(output)
    } catch (error: Exception) {
      file.failWrite(output)
      throw error
    }
    val checksum = MessageDigest.getInstance("SHA-256").apply { update(header) }.digest(encrypted)
    authenticated.put(name, checksum)
    return checksum
  }

  private fun <T> withSerialized(value: Any, action: (ByteArray) -> T): T {
    val serialized = if (value is String) org.json.JSONObject.quote(value) else value.toString()
    val bytes = serialized.toByteArray(Charsets.UTF_8)
    try {
      if (bytes.size > MAX_PLAIN_BYTES) throw BridgeFailure("STORAGE_TOO_LARGE", "本地配置总量超过 32MiB，未覆盖原状态")
      return action(bytes)
    } finally { bytes.fill(0) }
  }

  fun set(name: String, value: Any): Unit = withFile(name) { file ->
    val existing = read(file)
    if (existing != null && authenticated.get(name)?.contentEquals(digest(existing)) != true) {
      val bytes = if (sealed(existing) || protectPrivateKey) decrypt(name, existing) else existing
      try { parse(bytes) } finally { bytes.fill(0) }
    }
    withSerialized(value) {
      if (protectPrivateKey) writeEncrypted(name, file, it, createKey = existing == null)
      else writeJson(name, file, it)
      Unit
    }
  }

  /** 备份原始字节，再为已确认不兼容的记录启用新内容。整个过程禁止普通读写进入。 */
  fun recover(name: String, value: Any): String = directoryLock.write {
    withFile(name) { file ->
      withSerialized(value) { bytes ->
        val base = file.baseFile.name
        val storedFiles = (directory.list() ?: throw readFailure()).filter { it == base || it == "$base.bak" || it == "$base.new" }
        if (storedFiles.none { it == base || it == "$base.bak" }) {
          throw BridgeFailure("STORAGE_RECOVERY_MISSING", "没有可备份的旧配置，请重新读取")
        }
        if (!backupRoot.isDirectory && !backupRoot.mkdirs()) throw backupFailure()
        val archive = File(backupRoot, "recovery-${UUID.randomUUID()}")
        // 旧密文与已迁移的明文可以共存，恢复单个记录不得移动其他订阅或更换密钥。
        if (!unlocked()) throw cryptoUnavailable()
        if (!archive.mkdir()) throw backupFailure()
        try {
          for (filename in storedFiles) {
            File(directory, filename).inputStream().use { input ->
              FileOutputStream(File(archive, filename)).use { output ->
                input.copyTo(output)
                output.fd.sync()
              }
            }
          }
        } catch (_: IOException) { throw backupFailure() }
        if (protectPrivateKey) throw recoveryFailure()
        writeJson(name, file, bytes)
        archive.absolutePath
      }
    }
  }

  private fun rollbackKeyRecovery() {
    if (!unlocked()) throw cryptoUnavailable()
    try {
      // 固定的中间目录使进程崩溃后也能恢复旧密文。对应密钥在本次恢复前已不存在。
      if (directory.exists() && !directory.delete() && !directory.renameTo(File(backupRoot, "interrupted-${UUID.randomUUID()}"))) {
        throw IOException("Cannot move pending replacement")
      }
      synchronized(keyLock) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (store.containsAlias(alias)) store.deleteEntry(alias)
      }
      if (!pendingArchive.renameTo(directory)) throw IOException("Cannot restore archived state")
      authenticated.evictAll()
    } catch (_: Exception) { throw recoveryFailure() }
  }

  private fun backupFailure() = BridgeFailure("STORAGE_BACKUP_FAILED", "无法备份旧配置，已保留原文件")
  private fun recoveryFailure() = BridgeFailure("STORAGE_RECOVERY_FAILED", "无法启用新配置，旧配置仍保留在原位置或本地备份目录")
  private fun cryptoUnavailable() = BridgeFailure("STORAGE_CRYPTO_UNAVAILABLE", "系统加密服务暂不可用，已保留原文件，请解锁设备后重试")

  fun remove(name: String): Unit = withFile(name) {
    it.delete()
    authenticated.remove(name)
  }

  companion object {
    const val MAX_PLAIN_BYTES = 32 * 1024 * 1024
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val LEGACY_FORMAT = 1
    private const val CURRENT_FORMAT = 2
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
    private const val TAG_BYTES = TAG_BITS / 8
    private const val DATA_KEY_BYTES = 32
    private const val LEGACY_CHUNK_BYTES = 32 * 1024
    private const val LEGACY_DATA_OFFSET = 1 + IV_BYTES
    private const val LEGACY_OVERHEAD = LEGACY_DATA_OFFSET + TAG_BYTES
    private const val WRAPPED_KEY_END = LEGACY_DATA_OFFSET + DATA_KEY_BYTES + TAG_BYTES
    private const val CURRENT_DATA_OFFSET = WRAPPED_KEY_END + IV_BYTES
    private const val CURRENT_OVERHEAD = CURRENT_DATA_OFFSET + TAG_BYTES
    private val random = SecureRandom()

    private fun wrapAad(name: String) = "nodex-state:v2:key\u0000$name".toByteArray(Charsets.UTF_8)
    private fun payloadAad(name: String) = "nodex-state:v2:payload\u0000$name".toByteArray(Charsets.UTF_8)
    private fun digest(data: ByteArray) = MessageDigest.getInstance("SHA-256").digest(data)

    /** 调试密钥独立于 React Native 可读写的状态目录，也不随 Android 系统备份迁移。 */
    fun forMitm(context: Context) = SecureStore(File(context.noBackupFilesDir, "https-debug"), "nodex.https-debug.v1")

    private val fileLocks = Array(64) { Any() }
    private val directoryLocks = Array(16) { ReentrantReadWriteLock() }
    // React Native 重载可能短时存在两个桥实例，首次生成密钥必须跨实例互斥。
    private val keyLock = Any()
  }
}
