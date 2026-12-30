#import <React/RCTEventEmitter.h>
#import <notify.h>

// 仅发送唤醒信号。命令由宿主在主线程领取，订阅、凭据以及意图内容均不经过事件广播。
@interface NodexControlEvents : RCTEventEmitter
@property(nonatomic, assign) int widgetObserver;
@property(nonatomic, assign) BOOL observingWidget;
@end

@implementation NodexControlEvents
RCT_EXPORT_MODULE()

+ (BOOL)requiresMainQueueSetup { return NO; }

- (NSArray<NSString *> *)supportedEvents {
  return @[@"NodexVpnControlRequested", @"NodexMobileShortcutRequested"];
}

- (void)startObserving {
  // 通知仅唤醒宿主。宿主从 App Group 领取未过期的一次性意图。
  __weak NodexControlEvents *weakSelf = self;
  int token = 0;
  if (notify_register_dispatch("app.nodex.widget.power", &token, dispatch_get_main_queue(), ^(int unused) {
    [weakSelf sendEventWithName:@"NodexVpnControlRequested" body:nil];
  }) == NOTIFY_STATUS_OK) {
    self.widgetObserver = token;
    self.observingWidget = YES;
  }
  [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(requested:)
      name:@"NodexVpnControlRequested" object:nil];
  [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(requested:)
      name:@"NodexMobileShortcutRequested" object:nil];
}

- (void)requested:(NSNotification *)notification {
  [self sendEventWithName:notification.name body:nil];
}

- (void)stopObserving {
  if (self.observingWidget) { notify_cancel(self.widgetObserver); self.observingWidget = NO; }
  [[NSNotificationCenter defaultCenter] removeObserver:self name:@"NodexVpnControlRequested" object:nil];
  [[NSNotificationCenter defaultCenter] removeObserver:self name:@"NodexMobileShortcutRequested" object:nil];
}
@end
