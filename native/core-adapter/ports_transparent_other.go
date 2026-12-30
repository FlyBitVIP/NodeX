//go:build (!linux || android) && (!darwin || ios)

package coreadapter

import "io"

func openTransparentListeners(p PortSettings, host string, opened *[]io.Closer) error {
	if p.Redir != 0 || p.TProxy != 0 {
		return failure("UNSUPPORTED_CAPABILITY", "此平台不支持 redir/tproxy 透明代理端口", false)
	}
	return nil
}
