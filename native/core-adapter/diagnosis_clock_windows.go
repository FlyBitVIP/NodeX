package coreadapter

import (
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	performanceDLL       = windows.NewLazySystemDLL("kernel32.dll")
	performanceCounter   = performanceDLL.NewProc("QueryPerformanceCounter")
	performanceFrequency = performanceDLL.NewProc("QueryPerformanceFrequency")
)

// Windows 的 Go 单调时钟使用共享中断时钟，同一系统时钟周期内的多个 socket
// 回调可能取得完全相同的起止值。诊断各候选共用一份 QPC 时间基准，并在每次
// 新诊断时重新对齐事件日期。它不改变系统定时器精度或生产拨号行为。
func newDiagnosisClock() func() time.Time {
	var frequency, origin int64
	if ok, _, _ := performanceFrequency.Call(uintptr(unsafe.Pointer(&frequency))); ok == 0 || frequency <= 0 {
		return time.Now
	}
	epoch := time.Now()
	if ok, _, _ := performanceCounter.Call(uintptr(unsafe.Pointer(&origin))); ok == 0 {
		return time.Now
	}
	return func() time.Time {
		var tick int64
		if ok, _, _ := performanceCounter.Call(uintptr(unsafe.Pointer(&tick))); ok == 0 {
			return time.Now()
		}
		elapsed := tick - origin
		return epoch.Add(time.Duration(elapsed/frequency)*time.Second +
			time.Duration((elapsed%frequency)*int64(time.Second)/frequency))
	}
}
