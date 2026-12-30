#import "NodexGoCore.h"
#import <sys/socket.h>

#if __has_include(<NodexCore/NodexCore.h>)
#import <NodexCore/NodexCore.h>
#define NODEX_HAS_CORE 1
#elif __has_include(<NodexCore/NodexMobile.objc.h>)
#import <NodexCore/NodexMobile.objc.h>
#define NODEX_HAS_CORE 1
#elif !DEBUG
#error "NodexCore.xcframework 缺失或缺少当前 Apple 目标的头文件，请重新构建内核"
#else
#define NODEX_HAS_CORE 0
#endif

static NSString *NodexMissingCore(void) {
  return @"{\"ok\":false,\"error\":{\"code\":\"CORE_NOT_LINKED\",\"message\":\"此安装包未链接Mihomo苹果内核，请先构建并加入NodexCore.xcframework\",\"retryable\":false}}";
}

#if NODEX_HAS_CORE
@interface NodexPacketWriter : NSObject <NodexMobilePacketWriter>
@property(nonatomic, copy) NodexPacketWriteBlock writer;
@end
@implementation NodexPacketWriter
- (BOOL)writeFailed:(NSError **)error {
  if (error != nil) {
    *error = [NSError errorWithDomain:@"nodex.packetflow" code:1
      userInfo:@{NSLocalizedDescriptionKey: @"系统隧道当前无法接收数据包"}];
  }
  return NO;
}

- (BOOL)writePacket:(NSData *)packet version:(int32_t)version error:(NSError **)error {
  BOOL success = packet != nil && self.writer != nil && (version == 4 || version == 6) &&
    self.writer(@[packet], @[@(version == 4 ? AF_INET : AF_INET6)]);
  return success || [self writeFailed:error];
}

- (BOOL)writePackets:(NSData *)batch error:(NSError **)error {
  // 与 packetflow_batch.go 的双重限制一致。Go 回调返回后不可保留跨桥内存，
  // 因此每个 IP 包在本次调用内拥有独立数据，协议和包的顺序严格对应。
  if (!self.writer || batch.length == 0 || batch.length > 128 * 1024) return [self writeFailed:error];
  const uint8_t *bytes = batch.bytes;
  NSUInteger offset = 0;
  NSMutableArray<NSData *> *packets = [NSMutableArray arrayWithCapacity:32];
  NSMutableArray<NSNumber *> *protocols = [NSMutableArray arrayWithCapacity:32];
  while (offset < batch.length) {
    if (packets.count >= 32 || batch.length - offset < 2) return [self writeFailed:error];
    NSUInteger length = ((NSUInteger)bytes[offset] << 8) | bytes[offset + 1];
    offset += 2;
    if (!length || length > batch.length - offset) return [self writeFailed:error];
    uint8_t version = bytes[offset] >> 4;
    if (version != 4 && version != 6) return [self writeFailed:error];
    [packets addObject:[NSData dataWithBytes:bytes + offset length:length]];
    [protocols addObject:@(version == 4 ? AF_INET : AF_INET6)];
    offset += length;
  }
  return self.writer(packets, protocols) || [self writeFailed:error];
}
@end
#endif

@interface NodexGoCore ()
#if NODEX_HAS_CORE
@property(nonatomic, strong) NodexPacketWriter *packetWriter;
#endif
@end

@implementation NodexGoCore
- (BOOL)isAvailable { return NODEX_HAS_CORE == 1; }
- (NSString *)initializeDirectory:(NSString *)directory {
#if NODEX_HAS_CORE
  return NodexMobileInit(directory);
#else
  return NodexMissingCore();
#endif
}
- (NSString *)invokeMethod:(NSString *)method payload:(NSString *)payload {
#if NODEX_HAS_CORE
  return NodexMobileInvoke(method, payload);
#else
  return NodexMissingCore();
#endif
}
- (NSString *)startPacketFlow:(NodexPacketWriteBlock)writer {
#if NODEX_HAS_CORE
  NodexPacketWriter *sink = [NodexPacketWriter new];
  sink.writer = writer;
  self.packetWriter = sink;
  return NodexMobileStartPacketFlow(sink);
#else
  return NodexMissingCore();
#endif
}
- (NSString *)stopPacketFlow {
#if NODEX_HAS_CORE
  NSString *reply = NodexMobileStopPacketFlow();
  self.packetWriter = nil;
  return reply;
#else
  return NodexMissingCore();
#endif
}
- (BOOL)pushPacket:(NSData *)packet {
#if NODEX_HAS_CORE
  return NodexMobilePushPacket(packet);
#else
  return NO;
#endif
}
- (BOOL)pushPackets:(NSData *)batch {
#if NODEX_HAS_CORE
  return NodexMobilePushPackets(batch);
#else
  return NO;
#endif
}
@end
