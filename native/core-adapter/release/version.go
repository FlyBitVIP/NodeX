// Package release 读取打包端、共享界面及内核共同使用的版本记录。
package release

import (
	_ "embed"
	"encoding/json"
	"regexp"
	"runtime"

	"nodex/core-adapter/config"
)

//go:embed version.json
var data []byte

var Current = func() (version struct {
	Display string `json:"display"`
	Build   int64  `json:"build"`
}) {
	if err := json.Unmarshal(data, &version); err != nil || version.Display == "" || version.Build < 1 {
		panic("无效的 Nodex 发布版本")
	}
	return
}()

func SubscriptionUserAgent() string { return subscriptionUserAgentFor(runtime.GOOS) }

func subscriptionUserAgentFor(goos string) string {
	if goos == "darwin" {
		goos = "macos"
	}
	return config.SubscriptionUserAgent(goos, Current.Display)
}

var versionedDefault = regexp.MustCompile(`^Nodex/Mihomo/v[0-9]{4}\.[0-9]{4}\.[0-9]{6}$`)

// 只更新与产品默认格式匹配的 UA，用户自定义值保持不变。
func MigrateUserAgent(value string) string {
	if value == "Nodex/v0.1.0" || versionedDefault.MatchString(value) {
		return SubscriptionUserAgent()
	}
	return value
}
