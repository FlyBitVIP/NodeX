//go:build !windows

package coreadapter

import "time"

func (e *Engine) localLANAddress(_ time.Time) string { return "" }
