//go:build linux && !android

package coreadapter

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
)

func PinValidationGeoFiles(source, candidate string) (func(), error) {
	release := func() {}
	relative, err := filepath.Rel(source, candidate)
	if err != nil || !filepath.IsLocal(relative) || relative == "." {
		return release, os.ErrInvalid
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		return release, nil
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return release, err
	}
	resources := bundledGeoResources()
	for _, entry := range entries {
		name := entry.Name()
		if !entry.Type().IsRegular() || !slices.ContainsFunc(resources, func(r geoResource) bool { return r.matchesFilename(name) }) {
			continue
		}
		// 正式库通过原子替换更新，Mihomo 也先移除隔离目录中的无效库再下载。
		// 绑定到当前 inode 可以复用真实运行库，无须在每次校验解压一份。
		_ = root.Link(name, filepath.Join(relative, name))
	}
	return release, nil
}
