//go:build linux && !android

package coreadapter

import (
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// 测试使用隔离目录中的 DNS 配置，不改动系统设置。
func TestSystemDNSLinuxStubOnlyWhenAvailable(t *testing.T) {
	dir, err := os.MkdirTemp("", "dns-stub-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "resolv.conf")
	write := func(name, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("stub-resolv.conf", "nameserver 127.0.0.53\n")
	if values, reason := linuxSystemDNS(path, dir); len(values) != 0 || reason == "" || strings.Contains(reason, "resolv.conf") {
		t.Fatal("残留的存根配置不等于正在运行的解析服务", values, reason)
	}
	listener, err := net.Listen("unix", filepath.Join(dir, "io.systemd.Resolve"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if values, reason := linuxSystemDNS(path, dir); !slices.Equal(values, []string{"127.0.0.53"}) || reason != "" {
		t.Fatal(values, reason)
	}
	write("resolv.conf", "# nameserver 192.0.2.1\n nameserver   10.0.0.3 # lan\nnameserver fe80::2%en0\n")
	if values, reason := linuxSystemDNS(path, dir); !slices.Equal(values, []string{"10.0.0.3", "fe80::2%en0"}) || reason != "" {
		t.Fatal("覆盖了用户显式系统配置", values, reason)
	}
}
