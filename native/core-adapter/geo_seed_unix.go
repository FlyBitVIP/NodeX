//go:build !windows && !android

package coreadapter

import "os"

func publishSeedGeoResource(source, destination string) error {
	return os.Link(source, destination)
}
