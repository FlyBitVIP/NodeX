//go:build !android && nodex_geo_bundle

package coreadapter

import (
	"embed"
	"io"
)

//go:embed geo-seed/*.gz
var bundledGeo embed.FS

var openBundledGeoResource geoResourceOpener = func(name string) (io.ReadCloser, error) {
	return bundledGeo.Open("geo-seed/" + name)
}
