package com.nodex

import android.view.PointerIcon
import android.view.View
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.facebook.react.views.view.ReactViewGroup
import com.facebook.react.views.view.ReactViewManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NodexPointerIconsTest {
  /** 模拟列表的挂载、裁剪和重用，走真实 ReactViewManager 的 nativeID 更新路径。 */
  private class Row : ReactViewGroup(InstrumentationRegistry.getInstrumentation().targetContext) {
    private var attached = false
    private val listeners = mutableListOf<View.OnAttachStateChangeListener>()

    override fun isAttachedToWindow() = attached

    override fun addOnAttachStateChangeListener(listener: View.OnAttachStateChangeListener) {
      listeners.add(listener)
    }

    override fun removeOnAttachStateChangeListener(listener: View.OnAttachStateChangeListener) {
      listeners.remove(listener)
    }

    fun mount(value: Boolean) {
      attached = value
      listeners.toList().forEach {
        if (value) it.onViewAttachedToWindow(this) else it.onViewDetachedFromWindow(this)
      }
    }
  }

  @Test fun handlesDuplicateMarkersDisabledStateAndViewReuse() {
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val manager = ReactViewManager()
      val row = Row()
      val second = Row()
      val other = Row()
      val hand = PointerIcon.getSystemIcon(row.context, PointerIcon.TYPE_HAND)
      val arrow = PointerIcon.getSystemIcon(row.context, PointerIcon.TYPE_ARROW)
      manager.setNativeId(row, "nodex-pointer-hand")
      manager.setNativeId(second, "nodex-pointer-hand")
      manager.setNativeId(other, "other-control")
      listOf(row, second, other).forEach { it.mount(true) }
      assertEquals(hand, row.pointerIcon)
      assertEquals(hand, second.pointerIcon)
      assertNull(other.pointerIcon)
      manager.setNativeId(row, "nodex-pointer-auto")
      assertEquals(arrow, row.pointerIcon)
      row.mount(false)
      assertNull(row.pointerIcon)
      row.mount(true)
      assertEquals(arrow, row.pointerIcon)
      assertEquals(hand, second.pointerIcon)
      manager.setNativeId(row, "nodex-pointer-hand")
      assertEquals(hand, row.pointerIcon)
      assertFalse(row.isClickable)
      row.mount(false)
      assertNull(row.pointerIcon)
      row.mount(true)
      assertEquals(hand, row.pointerIcon)
      row.mount(false)
      manager.setNativeId(row, null)
      row.mount(true)
      assertNull(row.pointerIcon)
    }
  }
}
