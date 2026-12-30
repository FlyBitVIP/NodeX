package com.nodex

import android.net.Uri
import android.os.Bundle
import org.junit.Assert.*
import org.junit.Test

class ProfileFilePickerTest {
  private val file = Uri.parse("content://com.android.providers.downloads.documents/document/123")

  /** 模拟 DocumentsUI 前台时进程被回收，旧 Promise 不参与结果交付。 */
  @Test fun recoverySupportsEitherArrivalOrderAndConsumesOnlyOnce() {
    for (resultFirst in listOf(true, false)) {
      val state = Bundle()
      val old = ProfileFilePicker()
      old.open("新加坡", { fail("旧界面不可收到恢复结果") }) {}
      old.save(state)
      assertEquals(1, state.size())
      val picker = ProfileFilePicker()
      assertEquals("新加坡", picker.restore(state))
      val results = mutableListOf<Uri?>()
      if (resultFirst) picker.result(file)
      picker.resume { results.add(it) }
      picker.result(file)
      picker.result(file)
      assertEquals(listOf(file), results)
      picker.resume { assertNull(it) }
      assertFalse(picker.pending)
      assertTrue(Bundle().also { picker.save(it) }.isEmpty)
    }
  }

  @Test fun cancellationAndLaunchFailureAllowRetryWithoutOverwritingPendingSelection() {
    val picker = ProfileFilePicker()
    val state = Bundle()
    picker.open("", { assertNull(it) }) {}
    picker.save(state)
    picker.close()
    assertEquals("", picker.restore(state))
    picker.result(null)
    var cancelled = false
    picker.resume { cancelled = it == null }
    assertTrue(cancelled)
    val failed = runCatching { picker.open("失败", { fail() }) { error("no document provider") } }
    assertTrue(failed.isFailure)
    assertFalse(picker.pending)
    var selected: Uri? = null
    picker.open("手动选择", { selected = it }) {}
    picker.resume { assertNull(it) }
    assertTrue(picker.pending)
    picker.result(file)
    assertEquals(file, selected)
  }

  @Test fun streamingDecoderEnforcesBytesAndStrictUtf8AcrossChunkBoundaries() {
    val value = "A".repeat(8191) + "中😀"
    val bytes = value.toByteArray()
    assertEquals(value, readPickedText(bytes.inputStream(), bytes.size))
    fun code(bytes: ByteArray, limit: Int) =
      (runCatching { readPickedText(bytes.inputStream(), limit) }.exceptionOrNull() as? BridgeFailure)?.code
    assertEquals("FILE_TOO_LARGE", code(bytes, bytes.size - 1))
    assertEquals("FILE_ENCODING", code(bytes.copyOf(bytes.size - 1), bytes.size))
  }
}
