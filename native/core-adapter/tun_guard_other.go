//go:build !windows && !android

package coreadapter

import (
	"io"
	"net/netip"
)

// Windows 以外的平台继续由各自的系统 TUN 实现管理路由。
func startTunGuard(string, []netip.Prefix) (io.Closer, error) { return nil, nil }
