package com.nodex

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Message
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.uimanager.events.Event
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/** 网页只持有浏览器能力。订阅导入和外链操作由 RN 用户界面二次确认，不向网页注入 JS 原生桥。 */
class NodexPortalManager : SimpleViewManager<NodexPortalView>() {
  override fun getName() = "NodexPortalView"
  override fun createViewInstance(context: ThemedReactContext) = NodexPortalView(context)
  @ReactProp(name = "site") fun site(view: NodexPortalView, value: String?) { view.siteProp = value }
  @ReactProp(name = "userAgent") fun userAgent(view: NodexPortalView, value: String?) { view.userAgentProp = value }
  @ReactProp(name = "dark") fun dark(view: NodexPortalView, value: Boolean) { view.darkProp = value }
  @ReactProp(name = "navigation") fun navigate(view: NodexPortalView, value: String?) { view.navigationProp = value }
  override fun onAfterUpdateTransaction(view: NodexPortalView) {
    super.onAfterUpdateTransaction(view)
    view.applyPortalProps()
  }
  override fun onDropViewInstance(view: NodexPortalView) {
    view.dispose()
    super.onDropViewInstance(view)
  }
  override fun getExportedCustomDirectEventTypeConstants(): MutableMap<String, Any> =
    mutableMapOf("topPortalState" to mapOf("registrationName" to "onPortalState"))
}

class NodexPortalView(private val react: ThemedReactContext) : FrameLayout(react) {
  internal var siteProp: String? = null
  internal var userAgentProp: String? = null
  internal var darkProp = false
  internal var navigationProp: String? = null
  private var appliedPortalProps: Pair<String?, String?>? = null
  private var dark = false
  private var themeStartScript: ScriptHandler? = null
  private var site: PortalSite? = null
  private var browser: WebView? = null
  private var chooser: ValueCallback<Array<Uri>>? = null
  private var chooserCode = -1
  private var command: String? = null
  private var loadFailed = false
  private var navigationId = 0
  private var popup: WebView? = null

  companion object {
    // 系统选择器结果必须回到打开它的订阅，切走页面后的旧回调会被取消。
    private val nextRequest = AtomicInteger(12000)
  }
  private val resultListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != chooserCode) return
      val values = if (resultCode == Activity.RESULT_OK && data != null) {
        val clip = data.clipData
        val selected = if (clip == null) listOfNotNull(data.data) else (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
        selected.filter { it.scheme == "content" }.distinct().take(32).toTypedArray()
      } else null
      val current = chooser
      chooser = null
      chooserCode = -1
      current?.onReceiveValue(values)
    }
  }

  init { react.addActivityEventListener(resultListener) }

  internal fun applyPortalProps() {
    // 等站点和 UA 属性全部提交再打开网页，避免首次请求误用 WebView 的默认 UA。
    val requested = siteProp to userAgentProp
    val themeChanged = dark != darkProp
    dark = darkProp
    if (requested != appliedPortalProps) {
      appliedPortalProps = requested
      open(siteProp, userAgentProp)
    } else if (themeChanged) {
      browser?.let { web ->
        site?.let { installThemeStartScript(web, it) }
        applyPageTheme(web)
      }
    }
    navigate(navigationProp)
  }

  @JvmOverloads
  fun open(value: String?, userAgent: String? = null) {
    closeBrowser()
    if (value == null) return
    try {
      val agent = userAgent?.takeUnless(String::isBlank)
      require(agent == null || (agent.length <= 512 && agent.all { it in ' '..'~' }))
      val data = JSONArray(value)
      val target = PortalSite(data.getString(0), data.getString(1))
      site = target
      val profile = target.partition.takeIf { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }
      if (profile == null && !LegacyPortalPartition.claim(react.applicationContext, target.partition)) {
        fail("当前 WebView 的内嵌账户已绑定其他订阅。请在浏览器打开此订阅，或更新系统 WebView 以使用多个内嵌账户。")
        return
      }
      val pageType = if (profile != null) "document.contentType" else """
        (function () {
          if (document.querySelector('script[type="module"]') &&
              !document.querySelector('script[nomodule]') &&
              !('noModule' in document.createElement('script'))) return 'unsupported-modules';
          var root = document.getElementById('app');
          if (root && !root.hasChildNodes() && document.querySelector('script[type="module"][src]')) return 'unmounted-app';
          return document.contentType;
        })()
      """.trimIndent()
      val web = WebView(react)
      browser = web
      // 必须先选择隔离分区，再加载任何页面或访问 Cookie 管理器。
      if (profile != null) WebViewCompat.setProfile(web, profile)
      web.settings.apply {
        if (agent != null) userAgentString = agent
        javaScriptEnabled = true
        domStorageEnabled = true
        allowFileAccess = false
        allowContentAccess = false
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        setSupportMultipleWindows(true)
        javaScriptCanOpenWindowsAutomatically = false
      }
      installThemeStartScript(web, target)
      web.webViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
          if (request.isForMainFrame || request.method != "GET") return null
          return target.assetAtPrefix(request.url.toString())?.let {PortalAssets.read(react, it, agent)}
        }
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
          request.isForMainFrame && intercept(request.url.toString())
        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
          if (view !== browser) return
          if (intercept(url)) { view.stopLoading(); return }
          navigationId++
          loadFailed = false
          emit("loading")
        }
        override fun onPageFinished(view: WebView, url: String) {
          if (view !== browser || loadFailed || site?.classify(url) != PortalSite.Target.INTERNAL) return
          // 加载期间收到主题更新时，提交后以客户端的最新值为准。
          applyPageTheme(view)
          confirmPage(view, navigationId, pageType)
        }
        override fun onPageCommitVisible(view: WebView, url: String) {
          if (view === browser && site?.classify(url) == PortalSite.Target.INTERNAL) applyPageTheme(view)
        }
        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
          if (view === browser && !loadFailed) emit("history")
        }
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
          if (request.isForMainFrame && view === browser) fail(error.description.toString())
        }
        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
          if (request.isForMainFrame && view === browser) fail("用户中心返回 HTTP ${response.statusCode}")
        }
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
          if (view === browser) { closeBrowser(); fail("网页进程已退出，请重新加载。") }
          return true
        }
      }
      web.webChromeClient = object : WebChromeClient() {
        override fun onCreateWindow(view: WebView, dialog: Boolean, userGesture: Boolean, result: Message): Boolean {
          if (!userGesture || view !== browser || popup != null) return false
          // target=_blank 也必须经过同一导航校验；临时窗口不承载可交互内容。
          val child = WebView(react)
          if (profile != null) WebViewCompat.setProfile(child, profile)
          if (agent != null) child.settings.userAgentString = agent
          child.settings.allowFileAccess = false
          child.settings.allowContentAccess = false
          child.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
              if (request.isForMainFrame && view === browser) {
                val address = request.url.toString()
                if (!intercept(address)) view.loadUrl(address)
              }
              child.post { if (popup === child) {popup = null; child.destroy()} }
              return true
            }
          }
          popup = child
          (result.obj as WebView.WebViewTransport).webView = child
          result.sendToTarget()
          return true
        }
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
          if (view !== browser || site?.classify(view.url.orEmpty()) != PortalSite.Target.INTERNAL) return false
          chooser?.onReceiveValue(null)
          chooser = callback
          chooserCode = nextRequest.getAndUpdate { if (it >= 24000) 12000 else it + 1 }
          val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { '/' in it }
          val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(types.singleOrNull() ?: "*/*")
          if (types.size > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
          intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
          try {
            val activity = react.currentActivity ?: error("没有可用窗口")
            activity.startActivityForResult(intent, chooserCode)
          } catch (_: Exception) {
            chooser = null; chooserCode = -1; callback.onReceiveValue(null); emit("notice", "未能打开系统文件选择器")
          }
          return true
        }
      }
      addView(web, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
      // 页面与站内 API 交给 WebView 读取 Android 的系统代理配置，保留系统的 PAC 和排除规则。
      web.loadUrl(target.entry)
    } catch (_: Exception) {
      closeBrowser()
      fail("无法初始化用户中心，请检查通信地址和 Android System WebView。")
    }
  }

  private fun themeScript(target: PortalSite): String {
    val origin = JSONObject.quote(target.originRule)
    val prefix = JSONObject.quote(target.prefix).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    val scheme = if (dark) "dark" else "light"
    return """
      (function () {
        if (window.top !== window || window.location.origin !== new URL($origin).origin) return;
        var prefix = $prefix;
        if (prefix) {
          var path;
          try { path = decodeURIComponent(window.location.pathname); } catch (_) { return; }
          if (path !== prefix && path.indexOf(prefix + '/') !== 0) return;
        }
        if (window.__NODEX_COLOR_SCHEME__ === '$scheme') return;
        window.__NODEX_COLOR_SCHEME__ = '$scheme';
        window.dispatchEvent(new Event('nodex-color-scheme'));
      })();
    """.trimIndent()
  }

  private fun installThemeStartScript(web: WebView, target: PortalSite) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    themeStartScript?.remove()
    themeStartScript = WebViewCompat.addDocumentStartJavaScript(web, themeScript(target), setOf(target.originRule))
  }

  private fun applyPageTheme(web: WebView) {
    val target = site ?: return
    if (!loadFailed && target.classify(web.url.orEmpty()) == PortalSite.Target.INTERNAL) {
      // 旧 WebView 走页面提交回调。来源和主文档检查也可防止脚本串到同时发生的导航。
      web.evaluateJavascript(themeScript(target), null)
    }
  }

  private fun confirmPage(view: WebView, finished: Int, probe: String, remaining: Int = 5) {
    fun current() = view === browser && finished == navigationId && !loadFailed &&
      site?.classify(view.url.orEmpty()) == PortalSite.Target.INTERNAL
    if (!current()) return
    view.evaluateJavascript(probe) { type ->
      if (!current()) return@evaluateJavascript
      when (type) {
        "\"text/html\"", "\"application/xhtml+xml\"" -> emit("ready")
        "\"unsupported-modules\"" -> fail("当前 WebView 无法运行此面板的网页脚本，请在浏览器中打开。")
        "\"unmounted-app\"" -> {
          // 旧引擎可能识别 module 标签，却因不支持代码语法而无法挂载面板。给异步启动留出时间。
          if (remaining > 0) view.postDelayed({ confirmPage(view, finished, probe, remaining - 1) }, 600)
          else fail("用户中心的网页脚本未能启动，可在浏览器中打开。")
        }
        // 通信地址误配置时可能返回 200 JSON；避免将原始响应当作可用用户中心。
        else -> fail("通信地址未返回用户中心网页，请检查面板的客户端通信地址。")
      }
    }
  }

  private fun intercept(url: String): Boolean {
    return when (site?.classify(url)) {
      PortalSite.Target.INTERNAL -> false
      PortalSite.Target.BROWSER -> { emit("browser", url); true }
      PortalSite.Target.IMPORT -> { emit("import", url); true }
      else -> { emit("notice", "用户中心阻止了不支持的链接"); true }
    }
  }

  fun navigate(value: String?) {
    if (value == null || command == value) return
    command = value
    val web = browser ?: return
    when (value.substringBefore(':')) {
      "back" -> if (web.canGoBack()) web.goBack()
      "reload" -> web.reload()
    }
  }

  private fun fail(message: String) { loadFailed = true; emit("error", message) }
  private fun emit(kind: String, value: String = "") {
    val viewId = id
    if (viewId == NO_ID) { post { if (isAttachedToWindow) emit(kind, value) }; return }
    val payload = Arguments.createMap().apply {
      putString("kind", kind); putString("value", value); putBoolean("canGoBack", browser?.canGoBack() == true)
    }
    val surfaceId = UIManagerHelper.getSurfaceId(this@NodexPortalView)
    UIManagerHelper.getEventDispatcherForReactTag(react, viewId)?.dispatchEvent(object : Event<Nothing>(surfaceId, viewId) {
      override fun getEventName() = "topPortalState"
      override fun canCoalesce() = false
      override fun getEventData(): WritableMap = payload
    })
  }
  private fun closeBrowser() {
    site = null
    themeStartScript = null
    chooser?.onReceiveValue(null); chooser = null; chooserCode = -1
    popup?.destroy(); popup = null
    val old = browser
    browser = null
    old?.let { removeView(it); it.stopLoading(); it.destroy() }
  }
  fun dispose() { react.removeActivityEventListener(resultListener); closeBrowser() }
}
