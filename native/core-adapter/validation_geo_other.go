//go:build !windows && (!linux || android)

package coreadapter

// Apple/Android 在移动宿主内校验，不启动独立的桌面校验子进程。
func PinValidationGeoFiles(_, _ string) (func(), error) { return func() {}, nil }
