//go:build !windows && (!linux || android) && (!darwin || ios)

package coreadapter

func platformSystemProxySupported() bool { return false }
func (*Engine) setPlatformProxyLocked(enabled bool, _ int) error {
	if !enabled {
		return nil
	}
	return failure("UNSUPPORTED", "此平台由系统 VPN 接管流量，不设置系统 HTTP 代理", false)
}
