//go:build android || darwin || ios || nodex_apple_bindings

package mobile

import core "nodex/core-adapter"

func Init(dataDir string) string           { return core.Init(dataDir) }
func Invoke(method, payload string) string { return core.Invoke(method, payload) }
