//go:build !windows && !android

package coreadapter

import C "github.com/metacubex/mihomo/constant"

func directObservationRoute(proxy C.Proxy, _ uint64, _ bool, _ []string) (directObservation, error) {
	return directObservation{proxy: proxy, endpoint: ipv4EgressEndpoint}, nil
}
