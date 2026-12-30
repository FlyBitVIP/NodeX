package coreadapter

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"runtime"
)

type mitmKeyState struct {
	value [32]byte
	set   bool
}

func mitmUsesHostKey() bool {
	switch runtime.GOOS {
	case "darwin", "ios", "android":
		return true
	default:
		return false
	}
}

// 此操作只给使用系统密钥存储的应用宿主调用，不对 React Native 或隧道 RPC 开放。
func (e *Engine) setupMitmKeyLocked(payload string) (any, error) {
	if !mitmUsesHostKey() {
		return nil, failure("MITM_UNAVAILABLE", "当前平台不使用宿主调试密钥", false)
	}
	var options struct {
		Key string `json:"key"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, failure("MITM_KEY", "无法读取宿主调试密钥", false)
	}
	if len(options.Key) != base64.StdEncoding.EncodedLen(len(e.mitmKey.value)) {
		return nil, failure("MITM_KEY", "宿主调试密钥无效", false)
	}
	key, err := base64.StdEncoding.DecodeString(options.Key)
	defer clear(key)
	if err != nil || len(key) != len(e.mitmKey.value) {
		return nil, failure("MITM_KEY", "宿主调试密钥无效", false)
	}
	if e.mitmKey.set && subtle.ConstantTimeCompare(key, e.mitmKey.value[:]) != 1 {
		return nil, failure("MITM_KEY", "本次运行的调试密钥已初始化", false)
	}
	copy(e.mitmKey.value[:], key)
	e.mitmKey.set = true
	return map[string]bool{"ready": true}, nil
}

const mitmKeyPurpose = "Nodex HTTPS Debug CA v1"

func (key *mitmKeyState) cipher() (cipher.AEAD, error) {
	if key == nil || !key.set {
		return nil, errors.New("宿主调试密钥尚未加载")
	}
	block, err := aes.NewCipher(key.value[:])
	if err != nil {
		return nil, err
	}
	// Go 在每次封装时生成随机 GCM nonce，并将它和密文一起保存。
	return cipher.NewGCMWithRandomNonce(block)
}

func (key *mitmKeyState) wrap(plain []byte) ([]byte, error) {
	gcm, err := key.cipher()
	if err != nil {
		return nil, err
	}
	return gcm.Seal(nil, nil, plain, []byte(mitmKeyPurpose)), nil
}

func (key *mitmKeyState) unwrap(protected []byte) ([]byte, error) {
	gcm, err := key.cipher()
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, nil, protected, []byte(mitmKeyPurpose))
}
