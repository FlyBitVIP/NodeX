//go:build android

package mobile

import core "nodex/core-adapter"

// 回调带 error，让 gobind 正确清除 Java 异常，避免后续 JNI 调用中止进程。
type TunHandler interface {
	Protect(fd int32) (bool, error)
	TrafficApplication(protocol int32, localIP []byte, localPort int32, remoteIP []byte, remotePort int32) (string, error)
}

func SetTunFd(fd int32, handler TunHandler) string { return core.SetAndroidTunFd(fd, handler) }
func StopTunFd() string                            { return core.StopAndroidTunFd() }
func SetSystemDNS(addresses string) string         { return core.SetSystemDNS(addresses) }

func ExportVpnRecovery() string            { return core.ExportAndroidVPNRecovery() }
func ExportVpnSelection() string           { return core.ExportAndroidVPNSelection() }
func RestoreVpnRecovery(raw string) string { return core.RestoreAndroidVPNRecovery(raw) }
