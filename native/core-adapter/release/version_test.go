package release

import "testing"

func TestSubscriptionUserAgentPlatforms(t *testing.T) {
	for _, platform := range []struct{ goos, label string }{
		{"windows", "Windows"},
		{"darwin", "Mac"},
		{"android", "Android"},
		{"ios", "iOS"},
		{"linux", "Linux"},
	} {
		if got, want := subscriptionUserAgentFor(platform.goos), "mihomo.nodex/"+platform.label+"/"+Current.Display+" (clash.meta)"; got != want {
			t.Errorf("%s UA = %q，需要 %q", platform.goos, got, want)
		}
	}
}

func TestSubscriptionUserAgentMigration(t *testing.T) {
	for _, previous := range []string{"Nodex/v0.1.0", "Nodex/Mihomo/v2026.0102.030405", SubscriptionUserAgent()} {
		if got := MigrateUserAgent(previous); got != SubscriptionUserAgent() {
			t.Fatalf("默认 UA 迁移失败：%q", got)
		}
	}
	for _, custom := range []string{"CustomSub/2", "Nodex/v9", "Nodex/Mihomo/v2026.0102.030405 custom", "Nodex/Mihomo/Linux/v2026.0102.030405"} {
		if got := MigrateUserAgent(custom); got != custom {
			t.Fatalf("自定义 UA 发生变化：%q", got)
		}
	}
}
