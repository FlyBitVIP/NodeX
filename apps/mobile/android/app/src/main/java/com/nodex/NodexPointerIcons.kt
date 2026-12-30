package com.nodex

import android.os.Build
import android.view.PointerIcon
import android.view.View
import androidx.annotation.RequiresApi
import com.facebook.react.uimanager.util.ReactFindViewUtil

/**
 * 共享控件通过两种 nativeID 表示鼠标指针状态。
 * Fabric 设置或更新 nativeID 时通知所有匹配视图。
 * 只设置系统鼠标图标，不拦截触摸、悬停、点击或无障碍焦点事件。
 */
@RequiresApi(Build.VERSION_CODES.N)
internal object NodexPointerIcons : ReactFindViewUtil.OnMultipleViewsFoundListener, View.OnAttachStateChangeListener {
  private const val HAND = "nodex-pointer-hand"
  private const val AUTO = "nodex-pointer-auto"

  fun install() {
    ReactFindViewUtil.addViewsListener(this, setOf(HAND, AUTO))
  }

  override fun onViewFound(view: View, nativeId: String) {
    // 启用与禁用频繁切换时，只保留一个挂载监听。监听器不持有视图或 Activity。
    view.removeOnAttachStateChangeListener(this)
    view.addOnAttachStateChangeListener(this)
    if (view.isAttachedToWindow) applyIcon(view, nativeId)
  }

  override fun onViewAttachedToWindow(view: View) {
    // 列表裁剪后重新挂载应恢复手形；Fabric 回收复用时则已清掉原先的标记。
    applyIcon(view, view.getTag(com.facebook.react.R.id.view_tag_native_id) as? String)
  }

  override fun onViewDetachedFromWindow(view: View) {
    view.pointerIcon = null
  }

  private fun applyIcon(view: View, nativeId: String?) {
    view.pointerIcon = when (nativeId) {
      HAND -> PointerIcon.getSystemIcon(view.context, PointerIcon.TYPE_HAND)
      // null 会让父布局继续询问下层视图，禁用控件或遮罩可能误用下层按钮的手形。
      AUTO -> PointerIcon.getSystemIcon(view.context, PointerIcon.TYPE_ARROW)
      else -> {
        view.removeOnAttachStateChangeListener(this)
        null
      }
    }
  }
}
