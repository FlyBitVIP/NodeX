package coreadapter

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"golang.org/x/sys/windows"
)

// PinValidationGeoFiles 只为 Mihomo 认可的本地地理库建立临时目录项。未用到的库不会读取或复制。
// 文件已存在时由 Mihomo 自己选择名称并校验格式；缺少或损坏时仍从本次配置的地址下载。
func PinValidationGeoFiles(source, candidate string) (release func(), err error) {
	var pins []windows.Handle
	release = func() {
		for _, h := range pins {
			windows.CloseHandle(h)
		}
	}
	root, openErr := os.OpenRoot(source)
	if openErr != nil {
		return release, nil
	}
	defer root.Close()
	relative, relErr := filepath.Rel(source, candidate)
	if relErr != nil || !filepath.IsLocal(relative) || relative == "." {
		return release, os.ErrInvalid
	}
	files, _ := fs.ReadDir(root.FS(), ".")
	resources := bundledGeoResources()
	for _, file := range files {
		if !file.Type().IsRegular() || !slices.ContainsFunc(resources, func(r geoResource) bool { return r.matchesFilename(file.Name()) }) {
			continue
		}
		destination := filepath.Join(candidate, file.Name())
		// Root.Link 约束两个路径在私有根目录内，且不会跟随源文件的最后一级符号链接。
		if root.Link(file.Name(), filepath.Join(relative, file.Name())) != nil {
			continue // 文件在更新中或文件系统不支持硬链接，沿用空目录校验。
		}
		// 从新建的链接本身取锁，源路径此刻即使被原子替换，锁和子进程看到的也是同一文件。
		name, _ := windows.UTF16PtrFromString(destination)
		h, openErr := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE,
			nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if openErr == nil {
			var info windows.ByHandleFileInformation
			if windows.GetFileInformationByHandle(h, &info) == nil && info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) == 0 {
				// 不共享 WRITE：校验进程不能原地改写正式库。共享 DELETE：资源更新可原子替换，
				// Mihomo 也可以在隔离目录删除无效库并重新下载。
				pins = append(pins, h)
				continue
			}
			windows.CloseHandle(h)
		}
		if err := os.Remove(destination); err != nil {
			return release, err // 未加锁的链接无法删除，调用方改用全新的空目录。
		}
	}
	return release, nil
}
