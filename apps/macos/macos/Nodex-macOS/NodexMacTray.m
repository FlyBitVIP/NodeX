#import <React/RCTEventEmitter.h>

// 只转发本进程的菜单和窗口事件。所有通知均在 AppKit 主线程同步。
@interface NodexMacTray : RCTEventEmitter
@end

@implementation NodexMacTray
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return YES; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }
- (NSArray<NSString *> *)supportedEvents {
  return @[@"NodexTrayCommand", @"NodexWindowHidden", @"NodexWindowRestored"];
}
- (void)startObserving {
  [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(forwardEvent:)
                                              name:@"NodexTrayCommand" object:nil];
}
- (void)stopObserving {
  for (NSString *name in self.supportedEvents) {
    [[NSNotificationCenter defaultCenter] removeObserver:self name:name object:nil];
  }
}
- (void)forwardEvent:(NSNotification *)note {
  [self sendEventWithName:note.name body:note.object];
}
RCT_EXPORT_METHOD(setWindowRestoreEvents:(BOOL)enabled) {
  // JS 安装完两个监听器后才开始通知。重复启用或热重载不累积监听器。
  NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
  for (NSString *name in @[@"NodexWindowHidden", @"NodexWindowRestored"]) {
    [center removeObserver:self name:name object:nil];
    if (enabled) [center addObserver:self selector:@selector(forwardEvent:) name:name object:nil];
  }
}
RCT_EXPORT_METHOD(setCommands:(NSInteger)flags) {
  [[NSNotificationCenter defaultCenter] postNotificationName:@"NodexTrayFlags" object:@(flags)];
}
RCT_EXPORT_METHOD(finishCommand:(BOOL)show) {
  [[NSNotificationCenter defaultCenter] postNotificationName:@"NodexTrayFinished" object:@(show)];
}
@end
