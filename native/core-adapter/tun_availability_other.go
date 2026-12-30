//go:build !linux

package coreadapter

func linuxTunAvailable() bool    { return false }
func linuxTunIPv6Disabled() bool { return false }
