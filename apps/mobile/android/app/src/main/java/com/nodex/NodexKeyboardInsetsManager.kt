package com.nodex

import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.events.Event

/** 主页面和 Modal 分属不同窗口，各自在本窗口测量输入法实际遮住的区域。 */
class NodexKeyboardInsetsManager : SimpleViewManager<NodexKeyboardInsets>() {
  override fun getName() = "NodexKeyboardInsets"
  override fun createViewInstance(context: ThemedReactContext) = NodexKeyboardInsets(context)
  override fun getExportedCustomDirectEventTypeConstants(): MutableMap<String, Any> =
    mutableMapOf("topKeyboardInset" to mapOf("registrationName" to "onKeyboardInset"))
}

class NodexKeyboardInsets(private val react: ThemedReactContext) : View(react) {
  private val position = IntArray(2)
  private var lastBottom = 0

  init {
    // 全屏布局下 adjustResize 不一定缩小根视图。切换数字键盘、候选栏时，
    // IME 可以一直处于显示状态，不能只依赖 keyboardDidShow。
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      updateInset(insets)
      insets
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    ViewCompat.requestApplyInsets(this)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    if (changed) ViewCompat.getRootWindowInsets(this)?.let(::updateInset)
  }

  private fun updateInset(insets: WindowInsetsCompat) {
    if (height == 0 || id == NO_ID) return
    val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
    getLocationInWindow(position)
    // 观察视图始终覆盖整个宿主，扣除系统已经缩小的部分，避免叠加两次键盘高度。
    val overlap = (position[1] + height - (rootView.height - ime)).coerceIn(0, height)
    if (overlap == lastBottom) return
    val dispatcher = UIManagerHelper.getEventDispatcher(react) ?: return
    lastBottom = overlap
    val dp = overlap.toDouble() / resources.displayMetrics.density
    val surfaceId = UIManagerHelper.getSurfaceId(this)
    dispatcher.dispatchEvent(object : Event<Nothing>(surfaceId, id) {
      override fun getEventName() = "topKeyboardInset"
      override fun getEventData() = Arguments.createMap().apply { putDouble("bottom", dp) }
    })
  }
}
