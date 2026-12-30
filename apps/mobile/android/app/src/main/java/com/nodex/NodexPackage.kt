package com.nodex

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/** 注册原生桥和视图管理器，VPN 服务的生命周期独立于 React 页面和 Activity。 */
class NodexPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
    listOf(NodexBridge(context), NodexShortcutEvents(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
    listOf(NodexPortalManager(), NodexKeyboardInsetsManager())
}
