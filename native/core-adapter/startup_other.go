//go:build !windows

package coreadapter

func startupGet() (any, error) { return map[string]bool{"supported": false, "enabled": false}, nil }
func startupSet(enabled bool) (any, error) {
	return nil, failure("UNSUPPORTED_CAPABILITY", "此平台不支持 Windows 登录启动项", false)
}
