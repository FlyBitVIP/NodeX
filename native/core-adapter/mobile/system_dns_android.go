//go:build android && cmfa

package mobile

import core "nodex/core-adapter"

// 仅供拥有活动连接的 Android VPN 服务调用，不暴露为通用 JS 命令。
func RefreshSystemDNS(addresses string) string { return core.RefreshAndroidDNS(addresses) }
