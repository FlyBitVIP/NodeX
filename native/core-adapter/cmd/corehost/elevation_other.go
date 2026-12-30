//go:build !windows

package main

import "fmt"

func validateElevationIdentity(ownerSID, eventName string) error {
	return fmt.Errorf("此平台不使用 Windows 提升权限握手")
}
func openElevationReady(ownerSID, eventName string) (func() error, func() error, func(), error) {
	return nil, nil, nil, validateElevationIdentity(ownerSID, eventName)
}
