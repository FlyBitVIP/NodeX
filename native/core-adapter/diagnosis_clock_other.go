//go:build !windows

package coreadapter

import "time"

func newDiagnosisClock() func() time.Time { return time.Now }
