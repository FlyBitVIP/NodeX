//go:build !android && (!darwin || ios)

package coreadapter

import (
	"io"

	LC "github.com/metacubex/mihomo/listener/config"
)

func (*Engine) openPlatformTun(options LC.Tun, router tunBackend) (io.Closer, error) {
	return openDesktopTun(options, router)
}
