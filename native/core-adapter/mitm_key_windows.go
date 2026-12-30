package coreadapter

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

const mitmPlatformSupported = true

// DPAPI 以当前登录用户封装私钥；设置 IPC、日志和 .crt 导出皆只读取公钥证书。
func mitmKeyDPAPI(data []byte, encrypt bool) ([]byte, error) {
	if len(data) == 0 || len(data) > 32<<10 {
		return nil, errors.New("CA 私钥不可用")
	}
	input := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var output windows.DataBlob
	var err error
	if encrypt {
		err = windows.CryptProtectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output)
	} else {
		err = windows.CryptUnprotectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(output.Data)))
	result := unsafe.Slice(output.Data, int(output.Size))
	defer clear(result)
	return append([]byte(nil), result...), nil
}

func protectMitmKey(data []byte, _ *mitmKeyState) ([]byte, error) {
	return mitmKeyDPAPI(data, true)
}

func unprotectMitmKey(data []byte, _ *mitmKeyState) ([]byte, error) {
	return mitmKeyDPAPI(data, false)
}
