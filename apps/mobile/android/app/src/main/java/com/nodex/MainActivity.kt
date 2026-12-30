package com.nodex

import android.app.ActivityManager
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.MotionEvent
import android.window.BackEvent
import android.window.OnBackAnimationCallback
import android.window.OnBackInvokedDispatcher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {
  internal val profilePicker = ProfileFilePicker()
  private val profileDocument = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
    profilePicker.result(result.data?.data?.takeIf { result.resultCode == RESULT_OK })
  }
  private var recoveredProfileName: String? = null

  internal fun selectProfile(name: String, receive: (Uri?) -> Unit) {
    profilePicker.open(name, receive) {
      // 文档选择器仅列出支持流式读取的本地或云端文档。
      profileDocument.launch(Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
        .setType("*/*").putExtra(Intent.EXTRA_MIME_TYPES,
          arrayOf("text/*", "application/yaml", "application/x-yaml", "application/octet-stream")))
    }
  }

  private var unregisterEdgeBack: (() -> Unit)? = null
  private var trackingLeftEdge = false
  private var cancelledLeftAt = 0L

  private fun edgeBack() {
    reactHost?.currentReactContext?.emitDeviceEvent("nodexEdgeBack")
  }

  // Android 10–13 没有返回手势的方向回调。系统接管左缘触摸时先发送 CANCEL，
  // 抬手后才发送虚拟返回键。仅记录系统接管事件，不影响点击、滚动和三键导航。
  @Suppress("DEPRECATION")
  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (Build.VERSION.SDK_INT in 29..33) {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          cancelledLeftAt = 0L
          val left = window.decorView.rootWindowInsets?.systemGestureInsets?.left ?: 0
          trackingLeftEdge = event.x >= 0 && event.x < left
        }
        MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_UP -> trackingLeftEdge = false
        MotionEvent.ACTION_CANCEL -> {
          if (trackingLeftEdge) cancelledLeftAt = event.eventTime
          trackingLeftEdge = false
        }
      }
    }
    return super.dispatchTouchEvent(event)
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    // 已取消的手势可能没有后续按键。新触摸、页面失焦或等待超时都使旧记录失效。
    if (cancelledLeftAt != 0L && event.keyCode == KeyEvent.KEYCODE_BACK &&
        event.flags and KeyEvent.FLAG_VIRTUAL_HARD_KEY != 0 && event.downTime - cancelledLeftAt in 0..2000L) {
      if (event.action == KeyEvent.ACTION_UP) {
        cancelledLeftAt = 0L
        if (!event.isCanceled) edgeBack()
      }
      return true
    }
    return super.dispatchKeyEvent(event)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // 系统启动窗口显示品牌图标，React 界面恢复常规背景。
    setTheme(R.style.AppTheme)
    PendingLinks.receive(intent)
    // RN 在 super.onCreate 中读取启动参数，恢复标记必须先于它准备好。
    recoveredProfileName = profilePicker.restore(savedInstanceState)
    super.onCreate(savedInstanceState)
    configureNavigationBar()
  }

  override fun onSaveInstanceState(outState: Bundle) {
    profilePicker.save(outState)
    super.onSaveInstanceState(outState)
  }

  override fun onStop() {
    super.onStop()
    // 系统选择器进入前台时释放可重建的图片缓存，VPN 服务和订阅不受影响。
    if (profilePicker.pending && Fresco.hasBeenInitialized()) {
      val manager = getSystemService(ActivityManager::class.java) ?: return
      val memory = ActivityManager.MemoryInfo()
      manager.getMemoryInfo(memory)
      if (manager.isLowRamDevice || memory.lowMemory) Fresco.getImagePipeline().clearMemoryCaches()
    }
  }

  override fun onDestroy() {
    profilePicker.close()
    super.onDestroy()
  }

  @Suppress("DEPRECATION") // Android 9 及以下使用 navigationBarColor，Android 10 起使用对比度设置。
  private fun configureNavigationBar() {
    // Android 7 的导航图标固定为白色，保留半透明黑底，壁纸仍可见。
    when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> window.isNavigationBarContrastEnforced = false
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.O -> window.navigationBarColor = Color.TRANSPARENT
      else -> window.navigationBarColor = Color.argb(128, 0, 0, 0)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    PendingLinks.receive(intent)
  }

  override fun onPostResume() {
    super.onPostResume()
    if (Build.VERSION.SDK_INT >= 34 && unregisterEdgeBack == null) {
      unregisterEdgeBack = registerEdgeBack()
    }
    NodexAppUpdate.resume(this)
  }

  override fun onPause() {
    trackingLeftEdge = false
    cancelledLeftAt = 0L
    unregisterEdgeBack?.invoke()
    unregisterEdgeBack = null
    NodexAppUpdate.pause(this)
    super.onPause()
  }

  // 系统手势导航会取消应用收到的触摸序列。Android 14 起可以区分左右边缘，
  // 从左边缘起手时只执行页面返回，避免在一级标签退回首页或退出。
  @RequiresApi(34)
  private fun registerEdgeBack(): () -> Unit {
    val dispatcher = onBackInvokedDispatcher
    val callback = object : OnBackAnimationCallback {
      private var fromLeft = false

      override fun onBackStarted(event: BackEvent) {
        fromLeft = event.swipeEdge == BackEvent.EDGE_LEFT
      }

      override fun onBackCancelled() {
        fromLeft = false
      }

      @Suppress("DEPRECATION")
      override fun onBackInvoked() {
        val leftEdge = fromLeft
        fromLeft = false
        if (leftEdge) {
          edgeBack()
        } else {
          // 右侧手势与返回键由 ReactActivity 的 BackHandler 处理。
          this@MainActivity.onBackPressed()
        }
      }
    }
    dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
    return { dispatcher.unregisterOnBackInvokedCallback(callback) }
  }

  override fun getMainComponentName(): String = "Nodex"

  override fun createReactActivityDelegate(): ReactActivityDelegate =
      object : DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled) {
        override fun getLaunchOptions(): Bundle? = recoveredProfileName?.let { name ->
          Bundle().apply { putString("nodexProfileDraft", name) }
        }
      }
}
