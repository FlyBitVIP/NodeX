//go:build !linux || android

package coreadapter

import "os"

func checkMitmSettingsDir(string) error { return nil }

func readMitmSettingsFile(directory string) ([]byte, error) {
	return os.ReadFile(mitmSettingsPath(directory))
}
