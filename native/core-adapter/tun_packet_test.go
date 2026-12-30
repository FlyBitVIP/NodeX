package coreadapter

import (
	"strings"
	"testing"

	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
)

func TestTunRouterSingTunStartup(t *testing.T) {
	// 通过生产入口验证 Mihomo 对路由器的运行时要求。无效的 UID 范围使构造函数
	// 在完成接口检查后返回，测试无需申请系统网卡或修改路由。
	listener, err := sing_tun.New(LC.Tun{
		Enable: true, Device: "nodex-test", IncludeUIDRange: []string{"invalid"},
	}, NewEngine().tunRouter())
	if listener != nil {
		_ = listener.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "parse include_uid_range") {
		t.Fatalf("未走到预期的 TUN 配置校验步骤：%v", err)
	}
}
