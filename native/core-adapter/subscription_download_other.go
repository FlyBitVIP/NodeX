//go:build !windows && !android

package coreadapter

import (
	"context"
	"net"
)

// Apple 的在线调用在 PacketTunnelProvider 内执行。扩展发起的外部连接不进入自己的隧道。
func subscriptionDirectDial(ctx context.Context, network, address string, _ subscriptionDownloadOptions) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, network, address)
}
