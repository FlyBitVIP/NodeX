//go:build (!android && !nodex_geo_bundle) || (android && !cgo)

package coreadapter

var openBundledGeoResource geoResourceOpener
