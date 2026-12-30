//go:build darwin && cgo

package coreadapter

/*
#cgo LDFLAGS: -lresolv
#cgo !ios LDFLAGS: -framework SystemConfiguration -framework CoreFoundation
#include <TargetConditionals.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <netdb.h>
#include <resolv.h>

// 通过系统 resolver API 读取 DNS，沙盒内的 resolv.conf 不作为配置来源。
// getnameinfo 仅格式化数字地址并保留 IPv6 scope，不触发反向解析。
typedef struct { char host[NI_MAXHOST]; } nodex_dns_host;
#if TARGET_OS_OSX
#include "system_dns_macos.h"
#else
// iOS 无公开的动态网络配置读取接口，仅使用隧道设置前读取的同一网络快照。
static int nodex_physical_dns(nodex_dns_host *out, int size) { return 0; }
#endif
static int nodex_dns_servers(nodex_dns_host *out, int size) {
	struct __res_state state = {0};
	if (res_ninit(&state) != 0) return -1;
	union res_sockaddr_union servers[MAXNS] = {0};
	int count = res_getservers(&state, servers, MAXNS);
	int used = 0;
	for (int i = 0; i < count && i < MAXNS && used < size; i++) {
		const struct sockaddr *sa = (const struct sockaddr *)&servers[i];
		if (sa->sa_family != AF_INET && sa->sa_family != AF_INET6) continue;
		if (getnameinfo(sa, sa->sa_len, out[used].host, NI_MAXHOST, NULL, 0, NI_NUMERICHOST) == 0) used++;
	}
	res_ndestroy(&state);
	return used;
}
*/
import "C"

import "slices"

func nativeSystemDNS() ([]string, string) {
	var result [16]C.nodex_dns_host
	n := int(C.nodex_dns_servers(&result[0], C.int(len(result))))
	if n < 0 {
		return nil, "Apple 系统解析器初始化失败"
	}
	addresses := make([]string, 0, n)
	for i := 0; i < n; i++ {
		addresses = append(addresses, C.GoString(&result[i].host[0]))
	}
	// PacketTunnel 接管默认解析器后，只有返回隧道自身且没有可用上游时
	// 才尝试读取物理服务。常规系统解析、企业 DNS 和用户显式上游均不改写。
	if slices.Contains(addresses, "198.18.0.2") && len(normalizePhysicalDNS(addresses, "")) == 0 {
		if count := int(C.nodex_physical_dns(&result[0], C.int(len(result)))); count > 0 {
			addresses = addresses[:0]
			for i := 0; i < count; i++ {
				addresses = append(addresses, C.GoString(&result[i].host[0]))
			}
		}
	}
	return addresses, ""
}
