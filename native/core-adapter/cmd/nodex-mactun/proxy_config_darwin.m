//go:build darwin && !ios

#import <Foundation/Foundation.h>
#import <SystemConfiguration/SystemConfiguration.h>
#include <string.h>

// 只操作本机物理网络服务。接管当前网络位置中所有已启用的 Wi-Fi、以太网，
// 包括暂时未连接的网卡，以便插拔网线时无需重新开启代理。不接管 VPN、utun。
static BOOL physicalService(SCNetworkServiceRef service) {
    SCNetworkInterfaceRef iface = SCNetworkServiceGetInterface(service);
    CFStringRef type = iface ? SCNetworkInterfaceGetInterfaceType(iface) : NULL;
    return type && (CFEqual(type, kSCNetworkInterfaceTypeEthernet) ||
                    CFEqual(type, kSCNetworkInterfaceTypeIEEE80211));
}

static id parseJSON(const char *text) {
    NSData *data = [NSData dataWithBytes:text length:strlen(text)];
    return [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
}

void nodex_proxy_end(const void *session) {
    SCPreferencesUnlock((SCPreferencesRef)session);
    CFRelease(session);
}

// 返回 0 表示取得锁并读到快照，1 表示锁正忙，其他错误不重试。
int nodex_proxy_begin(int restore, const char *keys, const void **session, char **current) {
    @autoreleasepool {
        NSArray *fields = parseJSON(keys);
        if (![fields isKindOfClass:[NSArray class]]) return -1;
        SCPreferencesRef prefs = SCPreferencesCreate(NULL, CFSTR("Nodex System Proxy"), NULL);
        if (!prefs) return -1;
        if (!SCPreferencesLock(prefs, FALSE)) {
            int result = SCError() == kSCStatusPrefsBusy ? 1 : -1;
            CFRelease(prefs);
            return result;
        }
        CFArrayRef services = NULL;
        if (restore) {
            services = SCNetworkServiceCopyAll(prefs);
        } else {
            SCNetworkSetRef location = SCNetworkSetCopyCurrent(prefs);
            if (location) {
                services = SCNetworkSetCopyServices(location);
                CFRelease(location);
            }
        }
        if (!services) {
            nodex_proxy_end(prefs);
            return -1;
        }
        NSMutableDictionary *values = [NSMutableDictionary dictionary];
        for (CFIndex i = 0; i < CFArrayGetCount(services); ++i) {
            SCNetworkServiceRef service = (SCNetworkServiceRef)CFArrayGetValueAtIndex(services, i);
            if (!physicalService(service) || (!restore && !SCNetworkServiceGetEnabled(service))) continue;
            NSString *identifier = (NSString *)SCNetworkServiceGetServiceID(service);
            if (!identifier) continue;
            SCNetworkProtocolRef proxy = SCNetworkServiceCopyProtocol(service, kSCNetworkProtocolTypeProxies);
            if (!proxy) continue;
            if (restore || SCNetworkProtocolGetEnabled(proxy)) {
                NSDictionary *config = (NSDictionary *)SCNetworkProtocolGetConfiguration(proxy);
                NSMutableDictionary *snapshot = [NSMutableDictionary dictionary];
                for (NSString *key in fields) {
                    if (config[key]) snapshot[key] = config[key];
                }
                values[identifier] = snapshot;
            }
            CFRelease(proxy);
        }
        CFRelease(services);
        NSData *data = [NSJSONSerialization isValidJSONObject:values]
            ? [NSJSONSerialization dataWithJSONObject:values options:0 error:NULL] : nil;
        if (!data || !(*current = strndup((const char *)data.bytes, data.length))) {
            nodex_proxy_end(prefs);
            return -1;
        }
        *session = prefs;
        return 0;
    }
}

// 使用同一偏好设置会话逐服务合并，在全部配置就绪后一次提交。无需调用外部命令，
// 不依赖本地化的服务名；中途失败时释放未提交的会话即可放弃整批变更。
int nodex_proxy_apply(const void *session, const char *patches) {
    @autoreleasepool {
        SCPreferencesRef prefs = (SCPreferencesRef)session;
        NSDictionary *changes = parseJSON(patches);
        if (![changes isKindOfClass:[NSDictionary class]]) return -1;
        for (NSString *identifier in changes) {
            NSDictionary *fields = changes[identifier];
            if (!fields.count) continue;
            SCNetworkServiceRef service = SCNetworkServiceCopy(prefs, (CFStringRef)identifier);
            if (!service) return -1;
            SCNetworkProtocolRef proxy = SCNetworkServiceCopyProtocol(service, kSCNetworkProtocolTypeProxies);
            CFRelease(service);
            if (!proxy) return -1;
            NSDictionary *config = (NSDictionary *)SCNetworkProtocolGetConfiguration(proxy);
            NSMutableDictionary *next = [NSMutableDictionary dictionaryWithDictionary:config ?: @{}];
            for (NSString *key in fields) {
                if (fields[key] == [NSNull null]) [next removeObjectForKey:key];
                else next[key] = fields[key];
            }
            BOOL ok = [next isEqualToDictionary:config] ||
                      SCNetworkProtocolSetConfiguration(proxy, (CFDictionaryRef)next);
            CFRelease(proxy);
            if (!ok) return -1;
        }
        if (!SCPreferencesCommitChanges(prefs)) return -1;
        return SCPreferencesApplyChanges(prefs) ? 0 : -1;
    }
}
