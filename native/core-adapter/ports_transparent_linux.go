//go:build linux && !android

package coreadapter

import (
	"fmt"
	"github.com/metacubex/mihomo/listener/redir"
	"github.com/metacubex/mihomo/listener/tproxy"
	"github.com/metacubex/mihomo/tunnel"
	"io"
	"net"
)

func openTransparentListeners(p PortSettings, host string, opened *[]io.Closer) error {
	if p.Redir > 0 {
		ln, err := redir.New(net.JoinHostPort(host, fmt.Sprint(p.Redir)), tunnel.Tunnel)
		if err != nil {
			return err
		}
		*opened = append(*opened, ln)
	}
	if p.TProxy > 0 {
		addr := net.JoinHostPort(host, fmt.Sprint(p.TProxy))
		ln, err := tproxy.New(addr, tunnel.Tunnel)
		if err != nil {
			return err
		}
		*opened = append(*opened, ln)
		udp, err := tproxy.NewUDP(addr, tunnel.Tunnel)
		if err != nil {
			return err
		}
		*opened = append(*opened, udp)
	}
	return nil
}
