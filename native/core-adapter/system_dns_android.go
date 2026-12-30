//go:build android && cmfa

package coreadapter

func RefreshAndroidDNS(payload string) string {
	return androidVPNRecoveryReply(func() (any, error) {
		return nil, defaultEngine.updateSystemDNS(payload, true)
	})
}
