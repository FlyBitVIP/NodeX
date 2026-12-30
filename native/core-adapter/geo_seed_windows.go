package coreadapter

import "golang.org/x/sys/windows"

func publishSeedGeoResource(source, destination string) error {
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(destination)
	if err != nil {
		return err
	}
	// MoveFile 不覆盖已存在的目标，也不要求配置目录位于支持硬链接的 NTFS。
	return windows.MoveFile(from, to)
}
