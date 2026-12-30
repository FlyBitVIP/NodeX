package main

import (
	"syscall"
	"unsafe"
)

func standaloneConsole() bool {
	// Explorer 双击时，新控制台只有本程序。已有 PowerShell/CMD 的控制台会多一个进程。
	var processes [2]uint32
	count, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetConsoleProcessList").Call(
		uintptr(unsafe.Pointer(&processes[0])), uintptr(len(processes)),
	)
	return count == 1
}
