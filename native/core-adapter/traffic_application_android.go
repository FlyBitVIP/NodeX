//go:build android

package coreadapter

import (
	"net"
	"net/netip"
	"strings"
	"syscall"

	"github.com/metacubex/mihomo/component/process"
	C "github.com/metacubex/mihomo/constant"
)

// 匹配 PROCESS-NAME 时必须使用当前套接字的真实包名。只有系统确认唯一归属
// 后才返回结果，查不到时由内核继续匹配后面的规则。显示名不参与分流。
func androidRulePackageName(metadata *C.Metadata) (string, error) {
	state := androidProtection.Load()
	name, label := androidTrafficApplication(metadata)
	if state == nil || state != androidProtection.Load() || name == "" || !validTrafficName(name) {
		return "", process.ErrNotFound
	}
	// 流量统计按包名缓存应用显示名，不保存 IP、端口或 UID。
	// 每条连接的应用归属均由系统独立确认。
	state.labels.Set(name, label)
	return name, nil
}

// 每个新连接只查询一次。路由阶段可能已把 fake-IP 还原成域名或改写目标地址，
// 系统仍以 TUN 收到的原始地址识别套接字，不能用改写后的地址或单独的端口推断应用。
func androidTrafficApplication(metadata *C.Metadata) (packageName, displayName string) {
	state := androidProtection.Load()
	if state == nil || metadata == nil || metadata.Type != C.TUN {
		return "", ""
	}
	var protocol int32
	var local, remote netip.AddrPort
	switch metadata.NetWork {
	case C.TCP:
		src, _ := metadata.RawSrcAddr.(*net.TCPAddr)
		dst, _ := metadata.RawDstAddr.(*net.TCPAddr)
		if src == nil || dst == nil {
			return "", ""
		}
		protocol, local, remote = syscall.IPPROTO_TCP, src.AddrPort(), dst.AddrPort()
	case C.UDP:
		src, _ := metadata.RawSrcAddr.(*net.UDPAddr)
		dst, _ := metadata.RawDstAddr.(*net.UDPAddr)
		if src == nil || dst == nil {
			return "", ""
		}
		protocol, local, remote = syscall.IPPROTO_UDP, src.AddrPort(), dst.AddrPort()
	default:
		return "", ""
	}
	if !local.IsValid() || !remote.IsValid() || local.Port() == 0 || remote.Port() == 0 {
		return "", ""
	}
	// 使用地址字节，避免宿主反复格式化、解析字符串或触发 DNS 查询。
	result, err := state.handler.TrafficApplication(protocol, local.Addr().Unmap().AsSlice(), int32(local.Port()),
		remote.Addr().Unmap().AsSlice(), int32(remote.Port()))
	if err != nil || androidProtection.Load() != state {
		return "", ""
	}
	// 包名不含换行。一次 JNI 调用取回包名及本地化名称，空结果表示无法确认来源。
	packageName, displayName, ok := strings.Cut(result, "\n")
	if !ok || packageName == "" {
		return "", ""
	}
	return packageName, displayName
}
