//go:build darwin && !ios

package coreadapter

import (
	"fmt"
	"github.com/metacubex/mihomo/listener/redir"
	"github.com/metacubex/mihomo/tunnel"
	"io"
	"net"
)

func openTransparentListeners(p PortSettings, host string, opened *[]io.Closer) error {
	if p.TProxy != 0 {
		return failure("UNSUPPORTED_CAPABILITY", "macOS 不支持 TProxy", false)
	}
	if p.Redir != 0 {
		if !redirPortsSupported() {
			return failure("UNSUPPORTED_CAPABILITY", "当前进程不能读取 /dev/pf，无法接入 Redir", false)
		}
		ln, err := redir.New(net.JoinHostPort(host, fmt.Sprint(p.Redir)), tunnel.Tunnel)
		if err != nil {
			return err
		}
		*opened = append(*opened, ln)
	}
	return nil
}
