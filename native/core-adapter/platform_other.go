//go:build !windows

package coreadapter

import "syscall"

const (
	listenAddrInUse    = syscall.EADDRINUSE
	listenAccessDenied = syscall.EACCES
	listenAddrNotAvail = syscall.EADDRNOTAVAIL
)
