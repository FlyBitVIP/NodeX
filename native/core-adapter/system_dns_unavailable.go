//go:build android || (!linux && !windows && (!darwin || !cgo))

package coreadapter

// Android 由宿主回调提供。缺少原生接口的构建不能猜测系统 DNS 或使用公共地址。
func nativeSystemDNS() ([]string, string) {
	return nil, "当前平台尚未提供物理网络 DNS"
}
