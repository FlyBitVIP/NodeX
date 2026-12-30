//go:build with_gvisor && ios && !macos && !maccatalyst

package coreadapter

// 当前 gomobile 为 macOS 也设置 GOOS=ios，必须结合目标标签区分手机与桌面。
const useIOSPacketStack = true
