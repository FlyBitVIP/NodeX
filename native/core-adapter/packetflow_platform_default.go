//go:build with_gvisor && (!ios || macos || maccatalyst)

package coreadapter

const useIOSPacketStack = false
