package coreadapter

import (
	"testing"
	"time"
)

func TestWindowsDiagnosisClockResolvesWithinSystemTick(t *testing.T) {
	clock := newDiagnosisClock()
	previous := clock()
	// 连续读取真实计数器，验证相邻 socket 回调可以分辨亚毫秒间隔。
	for range 10000 {
		now := clock()
		interval := now.Sub(previous)
		if interval < 0 {
			t.Fatal("拨号计时倒退")
		}
		if interval > 0 && interval < 100*time.Microsecond {
			return
		}
		previous = now
	}
	t.Fatal("Windows 的拨号时钟无法区分相邻回调")
}
