// 仅由 macOS 的 system_dns_apple.go 引入。系统 VPN 会接管全局 DNS，
// 此时按网络服务优先级寻找第一条带默认网关的物理链路，不能混合多个网络的上游。
#include <SystemConfiguration/SystemConfiguration.h>
#include <arpa/inet.h>
#include <net/if.h>
#include <stdio.h>
#include <string.h>

static CFDictionaryRef nodex_network_dict(CFStringRef key) {
	CFPropertyListRef value = SCDynamicStoreCopyValue(NULL, key);
	if (value && CFGetTypeID(value) == CFDictionaryGetTypeID()) return value;
	if (value) CFRelease(value);
	return NULL;
}

static CFDictionaryRef nodex_service_dict(CFStringRef domain, CFStringRef service, CFStringRef entity) {
	CFStringRef key = SCDynamicStoreKeyCreateNetworkServiceEntity(NULL, domain, service, entity);
	if (!key) return NULL;
	CFDictionaryRef dict = nodex_network_dict(key);
	CFRelease(key);
	return dict;
}

// 隧道接管全局解析后仍应尊重物理网络手填的 DNS。State 中可能只有 DHCP
// 给出的路由器地址，直接使用它会绕过用户设置，并额外触发本地网络权限请求。
static CFDictionaryRef nodex_service_dns(CFStringRef service) {
	CFDictionaryRef setup = nodex_service_dict(kSCDynamicStoreDomainSetup, service, kSCEntNetDNS);
	if (setup) {
		CFArrayRef servers = CFDictionaryGetValue(setup, kSCPropNetDNSServerAddresses);
		if (servers && CFGetTypeID(servers) == CFArrayGetTypeID() && CFArrayGetCount(servers) > 0) {
			return setup;
		}
		CFRelease(setup);
	}
	return nodex_service_dict(kSCDynamicStoreDomainState, service, kSCEntNetDNS);
}

static int nodex_default_link(CFStringRef service, CFStringRef family, CFStringRef gateway, char *name) {
	CFDictionaryRef link = nodex_service_dict(kSCDynamicStoreDomainState, service, family);
	if (!link) return 0;
	CFStringRef iface = CFDictionaryGetValue(link, kSCPropInterfaceName);
	int active = CFDictionaryContainsKey(link, gateway) && iface && CFGetTypeID(iface) == CFStringGetTypeID()
		&& CFStringGetCString(iface, name, IF_NAMESIZE, kCFStringEncodingUTF8)
		&& strncmp(name, "utun", 4) != 0 && strncmp(name, "ppp", 3) != 0 && if_nametoindex(name) != 0;
	CFRelease(link);
	return active;
}

static int nodex_physical_dns(nodex_dns_host *out, int size) {
	CFDictionaryRef setup = nodex_network_dict(CFSTR("Setup:/Network/Global/IPv4"));
	if (!setup) return 0;
	CFArrayRef order = CFDictionaryGetValue(setup, kSCPropNetServiceOrder);
	CFIndex count = order && CFGetTypeID(order) == CFArrayGetTypeID() ? CFArrayGetCount(order) : 0;
	int used = 0;
	for (CFIndex i = 0; i < count; i++) {
		CFStringRef service = CFArrayGetValueAtIndex(order, i);
		if (CFGetTypeID(service) != CFStringGetTypeID()) continue;
		char name[IF_NAMESIZE];
		if (!nodex_default_link(service, kSCEntNetIPv4, kSCPropNetIPv4Router, name)
			&& !nodex_default_link(service, kSCEntNetIPv6, kSCPropNetIPv6Router, name)) continue;
		// 主链路 DNS 尚未就绪时等待重试，禁止把请求交给低优先级网络或专用域解析器。
		CFDictionaryRef dns = nodex_service_dns(service);
		if (!dns) break;
		CFArrayRef servers = CFDictionaryGetValue(dns, kSCPropNetDNSServerAddresses);
		if (servers && CFGetTypeID(servers) == CFArrayGetTypeID()
			&& !CFDictionaryContainsKey(dns, kSCPropNetDNSSupplementalMatchDomains)) {
			for (CFIndex j = 0; j < CFArrayGetCount(servers) && used < size; j++) {
				CFStringRef value = CFArrayGetValueAtIndex(servers, j);
				char *host = out[used].host;
				if (CFGetTypeID(value) != CFStringGetTypeID()
					|| !CFStringGetCString(value, host, NI_MAXHOST, kCFStringEncodingUTF8)) continue;
				struct in6_addr ip;
				if (inet_pton(AF_INET6, host, &ip) == 1 && IN6_IS_ADDR_LINKLOCAL(&ip)) {
					size_t n = strlen(host);
					snprintf(host + n, NI_MAXHOST - n, "%%%s", name);
				}
				used++;
			}
		}
		CFRelease(dns);
		break;
	}
	CFRelease(setup);
	return used;
}
