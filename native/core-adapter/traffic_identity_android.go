package coreadapter

import (
	"strings"
	"unicode/utf8"

	C "github.com/metacubex/mihomo/constant"
)

const trafficKind = "app"

// 包名用于稳定归并，应用显示名只用于展示。系统未能确认时不猜测归属。
func trafficIdentity(metadata *C.Metadata) (string, string) {
	if metadata == nil {
		return "", ""
	}
	name, label := "", ""
	if state := androidProtection.Load(); state != nil && metadata.Type == C.TUN && metadata.Process != "" {
		if cached, ok := state.labels.Get(metadata.Process); ok {
			name, label = metadata.Process, cached
		}
	}
	if name == "" {
		name, label = androidTrafficApplication(metadata)
	}
	if name == "" || !validTrafficName(name) {
		return "", ""
	}
	if len(label) > 512 || !utf8.ValidString(label) || strings.ContainsAny(label, "\x00\r\n") {
		label = ""
	}
	return name, label
}
