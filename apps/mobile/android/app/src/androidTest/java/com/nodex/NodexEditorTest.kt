package com.nodex

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.graphics.Rect
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.nodex.core.mobile.Mobile
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 仅显式传入 editorProbe=true 时操作受控模拟器来源，普通测试/用户配置一律跳过。 */
@RunWith(AndroidJUnit4::class)
class NodexEditorTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
  private val context get() = instrumentation.targetContext

  private fun find(node: AccessibilityNodeInfo?, predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
    if (node == null) return null
    if (predicate(node)) return node
    repeat(node.childCount) {index -> find(node.getChild(index), predicate)?.let {return it}}
    return null
  }

  private fun awaitNode(scroll: Boolean = false, predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
    val deadline = SystemClock.elapsedRealtime() + 8_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val root = instrumentation.uiAutomation.rootInActiveWindow
      find(root) { it.isVisibleToUser && predicate(it) }?.let { return it }
      // 按配置名称滚动定位测试订阅，避免选中同一列表中的其他订阅。
      if (scroll) find(root) { it.isScrollable && it.isVisibleToUser }?.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
      SystemClock.sleep(if (scroll) 250 else 50)
    }
    throw AssertionError("在期限内未找到目标测试控件")
  }

  private fun click(description: String, scroll: Boolean = false) {
    val node = awaitNode(scroll) {it.contentDescription?.toString() == description}
    // 列表滚动后原坐标可能已被底部导航覆盖；优先触发无障碍树中命名准确的控件。
    if (node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return
    val bounds = Rect().also {node.getBoundsInScreen(it)}
    val time = SystemClock.uptimeMillis()
    for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
      val event = MotionEvent.obtain(time, SystemClock.uptimeMillis(), action, bounds.exactCenterX(), bounds.exactCenterY(), 0)
      event.source = InputDevice.SOURCE_TOUCHSCREEN
      instrumentation.sendPointerSync(event)
      event.recycle()
    }
  }

  private fun editor() = awaitNode {it.className == "android.widget.EditText" && it.contentDescription?.toString() == "配置编辑器"}

  private fun expectText(expected: String) {
    awaitNode {it.className == "android.widget.EditText" && it.contentDescription?.toString() == "配置编辑器" && it.text?.toString() == expected}
    instrumentation.waitForIdleSync()
    instrumentation.uiAutomation.waitForIdle(100, 2_000)
  }

  private fun paste(text: String) {
    instrumentation.runOnMainSync {context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("nodex-editor-test", text))}
    assertTrue("原生编辑器应接受系统粘贴", editor().performAction(AccessibilityNodeInfo.ACTION_PASTE))
  }

  @Test fun unicodeCaretNewlineAndSaveRoundTrip() {
    assumeTrue("仅显式测试模拟器时执行", InstrumentationRegistry.getArguments().getString("editorProbe") == "true")
    NodexRuntime.ensureInitialized(context)
    val initial = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assumeTrue("已有连接时不编辑任何来源", initial.optString("state") == "stopped")
    instrumentation.startActivitySync(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    click("订阅")
    click("新订阅 更多操作", scroll = true)
    click("编辑配置")
    val original = editor().text.toString()
    var expected = original
    assumeTrue("只允许固定测试配置", expected.contains("server: example.invalid") && expected.contains("password: test-only") && expected.contains("SchemeTest"))
    assertTrue(editor().performAction(AccessibilityNodeInfo.ACTION_FOCUS))

    // 通过系统粘贴重命名两处节点引用，验证中文和 Unicode 代理对。
    var cursor = 0
    while (true) {
      val index = expected.indexOf("SchemeTest", cursor)
      if (index < 0) break
      val position = index + "SchemeTest".length
      val selection = Bundle().apply {
        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, position)
        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, position)
      }
      assertTrue(editor().performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selection))
      paste("中文🔎Z")
      expected = expected.substring(0, position) + "中文🔎Z" + expected.substring(position)
      expectText(expected)
      // 富文本重排后退格应删除光标前的 Z。
      instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_DEL)
      expected = expected.substring(0, position) + "中文🔎" + expected.substring(position + "中文🔎Z".length)
      expectText(expected)
      cursor = position + "中文🔎".length
    }
    val position = expected.indexOf("mixed-port:")
    // 最终配置经过 YAML 归一化，端口字段可能正好位于文档开头。
    assertTrue("测试配置应含混合端口字段", position >= 0)
    assertTrue(editor().performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
      putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, position)
      putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, position)
    }))
    paste("# 换行测试🔎")
    expected = expected.substring(0, position) + "# 换行测试🔎" + expected.substring(position)
    expectText(expected)
    instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_ENTER)
    expected = expected.substring(0, position) + "# 换行测试🔎\n" + expected.substring(position + "# 换行测试🔎".length)
    expectText(expected)
    click("保存")
    click("新订阅 更多操作", scroll = true); click("编辑配置")
    val saved = editor().text.toString()
    assertEquals(2, Regex("SchemeTest中文🔎").findAll(saved).count())
    assertFalse("退格不能删错字符", saved.contains("中文🔎Z"))
    assertFalse("渲染不能自动增加尾空行", saved.endsWith("\n\n"))
    val after = NodexRuntime.requireOk(Mobile.invoke("core.snapshot", "{}"))
    assertEquals("stopped", after.optString("state"))
    assertEquals(initial.optLong("generation"), after.optLong("generation"))
    // 复原测试配置，确保重复执行时输入内容一致。
    val restore = Bundle().apply {putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, original)}
    assertTrue(editor().performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, restore))
    expectText(original)
    click("保存")
  }
}
