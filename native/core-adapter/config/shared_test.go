package config

import (
	"encoding/json"
	"reflect"
	"testing"
)

// 往返校验区分字段缺失与显式的 false、0，并检查 Go 结构覆盖了全部共享字段。
func TestSharedConfigFields(t *testing.T) {
	encoded, err := json.Marshal(shared)
	if err != nil {
		t.Fatal(err)
	}
	var original, decoded map[string]any
	if err := json.Unmarshal(data, &original); err != nil {
		t.Fatal(err)
	}
	// $schema 供编辑器校验和显示字段说明，不属于运行参数。
	delete(original, "$schema")
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(original, decoded) {
		t.Fatalf("共享配置字段与 Go 定义不一致，解码后为 %s", encoded)
	}
}

func TestSharedDefaultsWithinLimits(t *testing.T) {
	d, l := Application()
	if l.MinTestTimeoutMS < 1 || d.TestTimeoutMS < l.MinTestTimeoutMS || d.TestTimeoutMS > l.MaxTestTimeoutMS ||
		d.SubscriptionTimeoutMS < 1 || d.SubscriptionTimeoutMS > l.MaxSubscriptionTimeoutMS ||
		d.DNSQueryTimeoutMS < 1 || d.DNSQueryTimeoutMS > l.MaxDNSQueryTimeoutMS {
		t.Fatal("默认超时超出允许范围")
	}
	if d.TrafficRetentionDays < 1 || d.TrafficRetentionDays > l.MaxTrafficRetentionDays ||
		int(d.DesktopTunMTU) < l.MinTunMTU || int(d.DesktopTunMTU) > l.MaxTunMTU || l.MaxDNSHijackEntries < 1 {
		t.Fatal("流量保留天数或桌面 TUN 默认值超出允许范围")
	}
}
