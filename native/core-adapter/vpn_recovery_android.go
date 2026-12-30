//go:build android

package coreadapter

import "encoding/json"

// ExportAndroidVPNRecovery 仅供 VPN 服务调用，实际生效配置写入 Android 的加密存储。
func ExportAndroidVPNRecovery() string {
	return androidVPNRecoveryReply(func() (any, error) {
		e := defaultEngine
		e.mu.Lock()
		defer e.mu.Unlock()
		return e.exportHandoffLocked()
	})
}

// ExportAndroidVPNSelection 仅回传已应用的模式和完整手选集合。与完整记录取自
// 同一把锁的同一数据源，避免为每次点击序列化配置、订阅凭据和规则。
func ExportAndroidVPNSelection() string {
	return androidVPNRecoveryReply(func() (any, error) {
		e := defaultEngine
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.state != "running" || e.sourceConfig == "" {
			return nil, failure("NOT_RUNNING", "当前没有运行中的 VPN 会话", false)
		}
		return map[string]any{
			"revision": e.revision, "profileId": e.traffic.profile,
			"mode": e.mode, "selections": restorableSelections(),
		}, nil
	})
}

// RestoreAndroidVPNRecovery 恢复核心及手动选中的出口。系统 TUN 由 VPN 服务取得新描述符后接入。
func RestoreAndroidVPNRecovery(raw string) string {
	return androidVPNRecoveryReply(func() (any, error) {
		var value RuntimeHandoff
		if err := json.Unmarshal([]byte(raw), &value); err != nil || value.Start.Tun == nil {
			return nil, failure("INVALID_VPN_RECOVERY", "VPN 恢复记录无效", false)
		}
		return defaultEngine.RestoreHandoff(value)
	})
}

func androidVPNRecoveryReply(action func() (any, error)) (response string) {
	defer func() {
		if recover() != nil {
			response = encodeReply(nil, failure("CORE_PANIC", "处理 VPN 恢复记录时内核异常", true))
		}
	}()
	return encodeReply(action())
}
