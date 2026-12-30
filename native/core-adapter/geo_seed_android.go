//go:build cgo

package coreadapter

import (
	"io"
	"strings"

	"golang.org/x/mobile/asset"
)

// AAR 的资产目录只保存一份，避免通用 APK 中每个 ABI 的 Go 库重复携带数据库。
var openBundledGeoResource geoResourceOpener = func(name string) (io.ReadCloser, error) {
	return asset.Open("geo-seed/" + strings.TrimSuffix(name, ".gz") + ".seed")
}
