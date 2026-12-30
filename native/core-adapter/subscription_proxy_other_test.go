//go:build !windows

package coreadapter

import (
	"context"
	"net/url"
	"testing"
)

func TestSubscriptionSystemProxyMissing(t *testing.T) {
	target, err := url.Parse("https://subscription.invalid/")
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := subscriptionSystemProxy(context.Background(), target, subscriptionDownloadOptions{})
	if proxy != nil || err != nil {
		t.Fatalf("未配置代理应返回空值，实际为 %v，错误 %v", proxy, err)
	}
	if _, err := subscriptionSystemProxy(context.Background(), target, subscriptionDownloadOptions{SystemProxy: "invalid-proxy"}); err == nil {
		t.Fatal("已提供无效代理时应报告错误")
	}
}
