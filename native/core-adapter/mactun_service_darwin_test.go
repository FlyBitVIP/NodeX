//go:build darwin && !ios

package coreadapter

import (
	"bytes"
	"strings"
	"testing"

	"nodex/core-adapter/internal/mactun"
)

// 用户相同、签名身份相同时，任何常规重打包都应得到完全相同的 launchd 配置。
func TestMacTunStableServiceIdentity(t *testing.T) {
	a, err := macTunManifest(501)
	if err != nil {
		t.Fatal(err)
	}
	b, err := macTunManifest(501)
	if err != nil || !bytes.Equal(a, b) {
		t.Fatal("重复创建的服务定义不一致")
	}
	c, err := macTunManifest(502)
	if err != nil || bytes.Equal(a, c) {
		t.Fatal("不同用户不能复用授权")
	}
	if _, err = macTunManifest(0); err == nil {
		t.Fatal("无效用户")
	}
	if !bytes.Contains(a, []byte(mactun.Signer())) || strings.Contains(mactun.HostRequirement(), "cdhash") ||
		!strings.Contains(mactun.HostRequirement(), mactun.HostID) || !strings.Contains(mactun.HostRequirement(), mactun.Signer()) {
		t.Fatal("必须绑定发布证书和应用标识，不能绑定单次构建的哈希")
	}
}
