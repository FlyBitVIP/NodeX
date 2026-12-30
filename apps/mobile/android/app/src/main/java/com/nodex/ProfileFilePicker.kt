package com.nodex

import android.net.Uri
import android.os.Bundle
import java.io.FilterInputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.CharacterCodingException

/**
 * DocumentsUI 前台运行时，系统可能回收整个 Nodex 进程。AndroidX 会把结果交给
 * 重建后的 Activity，但原 JS Promise 已不存在。只在实例状态里记住输入框的名称，
 * 文件 URI 和正文不写入磁盘。系统结果与表单都就绪后仅交付一次。
 *
 * 生命周期与 MainActivity 相同，所有调用都在 UI 线程。
 */
internal class ProfileFilePicker {
  private var draft: String? = null
  private var delivered = false
  private var selected: Uri? = null
  private var receiver: ((Uri?) -> Unit)? = null
  val pending: Boolean get() = draft != null

  fun restore(state: Bundle?): String? {
    draft = state?.getString(STATE_KEY)
    return draft
  }

  fun save(state: Bundle) {
    draft?.let { state.putString(STATE_KEY, it) }
  }

  fun open(name: String, receive: (Uri?) -> Unit, launch: () -> Unit) {
    if (pending) throw BridgeFailure("FILE_PICKER_BUSY", "已有文件选择窗口")
    draft = name.take(200)
    receiver = receive
    try {
      launch()
    } catch (error: Throwable) {
      clear()
      throw error
    }
  }

  fun resume(receive: (Uri?) -> Unit) {
    // 过期的恢复请求不得再次打开系统选择器，也不能抢占后续选择的新文件。
    if (!pending || receiver != null) return receive(null)
    receiver = receive
    dispatch()
  }

  fun result(uri: Uri?) {
    if (!pending || delivered) return
    delivered = true
    selected = uri
    dispatch()
  }

  fun close() {
    val waiting = receiver
    clear()
    waiting?.invoke(null)
  }

  private fun dispatch() {
    val waiting = receiver ?: return
    if (!delivered) return
    val uri = selected
    clear()
    waiting(uri)
  }

  private fun clear() {
    draft = null
    receiver = null
    delivered = false
    selected = null
  }

  private companion object {
    const val STATE_KEY = "com.nodex.pendingProfileName"
  }
}

/** 按实际字节数限制文档。直接流式解码，避免同时保留可扩容字节数组、完整副本和解码缓冲。 */
internal fun readPickedText(source: InputStream, limit: Int): String {
  val bounded = object : FilterInputStream(source) {
    private var remaining = limit
    private fun consumed(count: Int) {
      if (count <= 0) return
      remaining -= count
      if (remaining < 0) throw BridgeFailure("FILE_TOO_LARGE", "配置文件超过 ${limit / (1024 * 1024)} MiB")
    }

    override fun read(): Int = super.read().also { if (it >= 0) consumed(1) }
    override fun read(bytes: ByteArray, offset: Int, length: Int): Int =
      super.read(bytes, offset, length).also { consumed(it) }
  }
  // 严格校验 UTF-8，拒绝含无效字节序列的配置。
  return try {
    InputStreamReader(bounded, Charsets.UTF_8.newDecoder()).readText()
  } catch (_: CharacterCodingException) {
    throw BridgeFailure("FILE_ENCODING", "配置必须使用 UTF-8 编码")
  }
}
