//go:build darwin || ios || android

package coreadapter

const mitmPlatformSupported = true

// 平台宿主通过私有 Keychain 或 Android Keystore 提供封装密钥。
func protectMitmKey(data []byte, key *mitmKeyState) ([]byte, error) {
	return key.wrap(data)
}

func unprotectMitmKey(data []byte, key *mitmKeyState) ([]byte, error) {
	return key.unwrap(data)
}
