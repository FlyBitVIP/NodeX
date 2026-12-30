#import <React/RCTViewManager.h>

// Fabric 通过已注册的视图管理器加载 WKWebView，事件与安卓端共用同一个 JS 组件。
@interface RCT_EXTERN_MODULE(NodexPortalViewManager, RCTViewManager)
RCT_EXPORT_VIEW_PROPERTY(site, NSString)
RCT_EXPORT_VIEW_PROPERTY(userAgent, NSString)
RCT_EXPORT_VIEW_PROPERTY(dark, BOOL)
RCT_EXPORT_VIEW_PROPERTY(navigation, NSString)
RCT_EXPORT_VIEW_PROPERTY(onPortalState, RCTDirectEventBlock)
@end
