#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(NodexBridge, NSObject)
RCT_EXTERN_METHOD(invoke:(NSString *)method payload:(NSString *)payload
  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
@end
