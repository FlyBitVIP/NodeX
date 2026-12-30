//go:build !windows

package coreadapter

import (
	"context"
	"net/url"
	"strings"
)

// Android、Apple 和 Linux 宿主从各自的系统代理服务解析当前 URL 的代理。
func subscriptionSystemProxy(_ context.Context, _ *url.URL, opts subscriptionDownloadOptions) (*url.URL, error) {
	if strings.TrimSpace(opts.SystemProxy) == "" {
		return nil, nil
	}
	return subscriptionProxyURL(opts.SystemProxy)
}
