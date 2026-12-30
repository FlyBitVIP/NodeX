package coreadapter

import (
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
)

type geoResourceOpener func(name string) (io.ReadCloser, error)

func bundledGeoResources() []geoResource {
	// 除地理库外，Mihomo 的 path-in-bundle 规则集也可使用官方离线内容。
	return append(geoResources(), geoResource{filename: "BundleMRS.7z"})
}

// 仅补齐缺失的数据库，不覆盖已下载的文件或订阅指定的更新地址。
func seedGeoResources(directory string, open geoResourceOpener) error {
	if open == nil {
		return nil // 直接 go test 或未带离线数据标签的开发构建。
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		return err
	}
	for _, resource := range bundledGeoResources() {
		if slices.ContainsFunc(entries, func(entry os.DirEntry) bool {
			return !entry.IsDir() && resource.matchesFilename(entry.Name())
		}) {
			continue
		}
		if err := installSeedGeoResource(directory, resource.filename, open); err != nil {
			return fmt.Errorf("补齐离线地理资源 %s 失败：%w", resource.filename, err)
		}
	}
	return nil
}

func installSeedGeoResource(directory, name string, open geoResourceOpener) error {
	packed, err := open(name + ".gz")
	if err != nil {
		return err
	}
	defer packed.Close()
	data, err := gzip.NewReader(packed)
	if err != nil {
		return err
	}
	defer data.Close()
	destination, err := os.CreateTemp(directory, ".geo-seed-*")
	if err != nil {
		return err
	}
	defer os.Remove(destination.Name())
	defer destination.Close()
	if _, err := io.Copy(destination, data); err != nil {
		return err
	}
	if err := destination.Sync(); err != nil {
		return err
	}
	if err := destination.Close(); err != nil {
		return err
	}
	// 同目录原子发布完整文件。另一进程已补齐或更新时保留对方的文件。
	if err := publishSeedGeoResource(destination.Name(), filepath.Join(directory, name)); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return nil
}
