//go:build windows

package coreadapter

import (
	"context"
	"net"
	"net/url"
	"path"
	"strings"
	"time"
	"unicode"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	subscriptionWinHTTP       = windows.NewLazySystemDLL("winhttp.dll")
	winHTTPGetUserProxyConfig = subscriptionWinHTTP.NewProc("WinHttpGetIEProxyConfigForCurrentUser")
	winHTTPGetProxyForURL     = subscriptionWinHTTP.NewProc("WinHttpGetProxyForUrl")
	winHTTPOpen               = subscriptionWinHTTP.NewProc("WinHttpOpen")
	winHTTPSetTimeouts        = subscriptionWinHTTP.NewProc("WinHttpSetTimeouts")
	winHTTPClose              = subscriptionWinHTTP.NewProc("WinHttpCloseHandle")
	freeWinHTTPString         = windows.NewLazySystemDLL("kernel32.dll").NewProc("GlobalFree")
	// 系统的同步 PAC API 可能比下载超时更晚返回，限制正在查询的本地操作数。
	subscriptionPACSlots = make(chan struct{}, 4)
)

type winHTTPUserProxyConfig struct {
	detect                     uint32
	autoConfig, server, bypass *uint16
}

type winHTTPAutoProxyOptions struct {
	flags, detect   uint32
	url             *uint16
	reserved        uintptr
	reservedSetting uint32
	logon           uint32
}

type winHTTPProxyInfo struct {
	access         uint32
	server, bypass *uint16
}

func subscriptionSystemProxy(ctx context.Context, target *url.URL, _ subscriptionDownloadOptions) (*url.URL, error) {
	var config winHTTPUserProxyConfig
	ok, _, err := winHTTPGetUserProxyConfig.Call(uintptr(unsafe.Pointer(&config)))
	if ok == 0 {
		return nil, err
	}
	autoConfig := takeWinHTTPString(config.autoConfig)
	server, bypass := takeWinHTTPString(config.server), takeWinHTTPString(config.bypass)
	if autoConfig != "" || config.detect != 0 {
		// PAC 成功返回 DIRECT 表示此 URL 明确绕过代理。仅查询失败才尝试系统手动设置。
		if proxy, resolved := windowsSubscriptionPAC(ctx, target, autoConfig, config.detect != 0); resolved {
			return proxy, nil
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return windowsSubscriptionProxyURL(target, server, bypass), nil
}

func takeWinHTTPString(ptr *uint16) string {
	if ptr == nil {
		return ""
	}
	value := windows.UTF16PtrToString(ptr)
	freeWinHTTPString.Call(uintptr(unsafe.Pointer(ptr)))
	return value
}

func windowsSubscriptionPAC(ctx context.Context, target *url.URL, config string, detect bool) (*url.URL, bool) {
	select {
	case subscriptionPACSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, false
	}
	deadline, _ := ctx.Deadline()
	budget := min(10_000, max(1, time.Until(deadline).Milliseconds()))
	type result struct {
		proxy    *url.URL
		resolved bool
	}
	done := make(chan result, 1)
	go func() {
		defer func() { <-subscriptionPACSlots }()
		proxy, resolved := windowsResolvePAC(target, config, detect, uintptr(budget))
		done <- result{proxy, resolved}
	}()
	select {
	case <-ctx.Done():
		return nil, false
	case resolved := <-done:
		return resolved.proxy, resolved.resolved
	}
}

func windowsResolvePAC(target *url.URL, config string, detect bool, timeout uintptr) (*url.URL, bool) {
	const autoDetect = 1
	const autoConfigURL = 2
	const noProxy = 1
	var options winHTTPAutoProxyOptions
	if detect {
		options.flags, options.detect = autoDetect, 1|2 // DHCP 与 DNS A 记录自动检测。
	}
	if config != "" {
		var err error
		options.url, err = windows.UTF16PtrFromString(config)
		if err != nil {
			return nil, false
		}
		options.flags |= autoConfigURL
	}
	agent, _ := windows.UTF16PtrFromString("Nodex")
	session, _, _ := winHTTPOpen.Call(uintptr(unsafe.Pointer(agent)), noProxy, 0, 0, 0)
	if session == 0 {
		return nil, false
	}
	defer winHTTPClose.Call(session)
	winHTTPSetTimeouts.Call(session, timeout, timeout, timeout, timeout)
	// HTTPS 的查询口令与路径无需进入系统 PAC，保留地址的源站以匹配代理策略。
	lookup := *target
	if lookup.Scheme == "https" {
		lookup = url.URL{Scheme: lookup.Scheme, Host: lookup.Host, Path: "/"}
	}
	address, err := windows.UTF16PtrFromString(lookup.String())
	if err != nil {
		return nil, false
	}
	var info winHTTPProxyInfo
	ok, _, _ := winHTTPGetProxyForURL.Call(session, uintptr(unsafe.Pointer(address)), uintptr(unsafe.Pointer(&options)), uintptr(unsafe.Pointer(&info)))
	server, bypass := takeWinHTTPString(info.server), takeWinHTTPString(info.bypass)
	if ok == 0 {
		return nil, false
	}
	if info.access == noProxy {
		return nil, true
	}
	return windowsSubscriptionProxyURL(target, server, bypass), true
}

func windowsSubscriptionProxyURL(target *url.URL, server, bypass string) *url.URL {
	host := strings.ToLower(strings.TrimSuffix(target.Hostname(), "."))
	bypassRules := strings.FieldsFunc(strings.ToLower(bypass), windowsProxySeparator)
	loopbackProxy := false
	for _, raw := range bypassRules {
		if raw == "<-loopback>" {
			loopbackProxy = true
		}
		if raw == "<local>" && !strings.ContainsAny(host, ".:") {
			return nil
		}
		if strings.Contains(raw, "://") {
			scheme, pattern, _ := strings.Cut(raw, "://")
			if scheme != target.Scheme {
				continue
			}
			raw = pattern
		}
		if pattern, port, err := net.SplitHostPort(raw); err == nil {
			actualPort := target.Port()
			if actualPort == "" {
				actualPort = map[string]string{"http": "80", "https": "443"}[target.Scheme]
			}
			if actualPort != port {
				continue
			}
			raw = pattern
		}
		if match, _ := path.Match(raw, host); match || strings.Trim(raw, "[]") == host {
			return nil
		}
	}
	if ip := net.ParseIP(host); !loopbackProxy && (host == "localhost" || host == "loopback" || ip.IsLoopback()) {
		return nil
	}
	var fallback *url.URL
	for _, raw := range strings.FieldsFunc(server, windowsProxySeparator) {
		kind, address, named := strings.Cut(raw, "=")
		if !named {
			address = kind
		}
		scheme := "http"
		if named && strings.EqualFold(kind, "socks") {
			scheme = "socks5"
		}
		if !strings.Contains(address, "://") {
			address = scheme + "://" + address
		}
		proxy, err := subscriptionProxyURL(address)
		if err != nil {
			continue
		}
		if named && strings.EqualFold(kind, target.Scheme) {
			return proxy
		}
		if fallback == nil && (!named || scheme == "socks5") {
			fallback = proxy
		}
	}
	return fallback
}

func windowsProxySeparator(r rune) bool { return r == ';' || unicode.IsSpace(r) }
