package coreadapter

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

type subscriptionDownloadOptions struct {
	URL             string   `json:"url"`
	UserAgent       string   `json:"userAgent"`
	Route           string   `json:"route"`
	Timeout         int64    `json:"timeout,omitempty"`
	PhysicalNetwork uint64   `json:"physicalNetwork"`
	PhysicalDNS     []string `json:"physicalDNS"`
	SystemProxy     string   `json:"systemProxy,omitempty"`
}

type subscriptionDial func(context.Context, string, string) (net.Conn, error)
type subscriptionLookup func(context.Context, string, string) ([]netip.Addr, error)

var errSubscriptionDownload = errors.New("更新订阅失败")

// 每次尝试使用独立传输。禁用环境代理和连接复用，避免第二次请求沿用直连套接字。
// 返回码用于区分可选的格式协商不受支持与明确的授权拒绝，避免在日志中暴露订阅 URL。
func (e *Engine) subscriptionDownload(payload string) (any, error) {
	var opts subscriptionDownloadOptions
	if err := decodePayload(payload, &opts); err != nil {
		return nil, err
	}
	if opts.Timeout < 0 || opts.Timeout > appLimits.MaxSubscriptionTimeoutMS {
		return nil, failure("INVALID_REQUEST", "订阅超时时间超出允许范围", false)
	}
	if opts.Timeout == 0 {
		opts.Timeout = appDefaults.SubscriptionTimeoutMS
	}
	target, err := url.Parse(opts.URL)
	if err != nil || !validSubscriptionURL(target) || len(opts.UserAgent) > appLimits.MaxUserAgentLength {
		return nil, failure("INVALID_REQUEST", "订阅请求参数无效", false)
	}
	// DNS、拨号、TLS、重定向和响应体共用一次下载的超时预算。
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(opts.Timeout)*time.Millisecond)
	defer cancel()
	return fetchSubscription(ctx, target, opts, subscriptionSystemProxy, subscriptionDirectDial)
}

func fetchSubscription(ctx context.Context, target *url.URL, opts subscriptionDownloadOptions,
	resolveProxy func(context.Context, *url.URL, subscriptionDownloadOptions) (*url.URL, error),
	dial func(context.Context, string, string, subscriptionDownloadOptions) (net.Conn, error),
) (any, error) {
	transport := &http.Transport{
		// Transport 的拨号上下文会脱离单次请求。专用连接直接跟随本次下载取消。
		DialContext: func(_ context.Context, network, address string) (net.Conn, error) {
			return dial(ctx, network, address, opts)
		},
		DisableKeepAlives: true,
	}
	if opts.Route == "system-proxy" {
		proxy, err := resolveProxy(ctx, target, opts)
		if ctx.Err() != nil {
			return nil, subscriptionRequestError(ctx, ctx.Err())
		}
		if err != nil {
			return nil, failure("SUBSCRIPTION_PROXY_RESOLVE", "无法读取该订阅地址的系统代理", true)
		}
		if proxy == nil {
			return nil, failure("SUBSCRIPTION_NO_SYSTEM_PROXY", "当前订阅网址未配置系统代理", false)
		}
		transport.Proxy = http.ProxyURL(proxy)
	} else if opts.Route != "direct" {
		return nil, errSubscriptionDownload
	}
	defer transport.CloseIdleConnections()
	client := http.Client{Transport: transport, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 5 || !validSubscriptionURL(req.URL) || via[len(via)-1].URL.Scheme == "https" && req.URL.Scheme != "https" {
			return failure("SUBSCRIPTION_REDIRECT", "订阅跳转地址无效或跳转次数过多", false)
		}
		if opts.Route == "system-proxy" {
			// 系统代理可能按 URL 匹配 PAC 规则和例外项。下一跳交给宿主重新解析。
			return http.ErrUseLastResponse
		}
		req.Header.Del("Referer")
		return nil
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, errSubscriptionDownload
	}
	req.Header.Set("User-Agent", opts.UserAgent)
	req.Header.Set("Sec-App-Name", "nodex")
	req.Header.Set("Accept", "application/yaml,text/yaml,text/plain,application/octet-stream")
	res, err := client.Do(req)
	if err != nil {
		return nil, subscriptionRequestError(ctx, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if opts.Route == "system-proxy" {
			switch res.StatusCode {
			case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
				if next, err := res.Location(); err == nil && validSubscriptionURL(next) && (target.Scheme != "https" || next.Scheme == "https") {
					return map[string]any{"status": res.StatusCode, "redirect": next.String()}, nil
				}
			}
		}
		return map[string]any{"status": res.StatusCode}, nil
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, MaxConfigBytes+1))
	if err != nil {
		return nil, subscriptionRequestError(ctx, err)
	}
	if len(body) > MaxConfigBytes {
		return nil, failure("CONTENT_TOO_LARGE", "订阅内容超过 10 MiB", false)
	}
	if !utf8.Valid(body) {
		return nil, failure("SUBSCRIPTION_ENCODING", "服务器返回的订阅不是有效的 UTF-8 文本", false)
	}
	headers := map[string]string{}
	for _, key := range []string{"api-type", "api-url", "profile-title", "profile-update-interval", "profile-web-page-url", "subscription-userinfo", "content-disposition"} {
		if v := res.Header.Get(key); v != "" {
			headers[key] = v
		}
	}
	return map[string]any{"status": res.StatusCode, "text": string(body), "headers": headers}, nil
}

func subscriptionRequestError(ctx context.Context, cause error) error {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return failure("SUBSCRIPTION_TIMEOUT", "更新订阅超时", true)
	}
	var detail *APIError
	if errors.As(cause, &detail) {
		return detail
	}
	// net/http 的原始错误可能包含完整 URL，只提取可安全展示的问题类型。
	return failure("SUBSCRIPTION_NETWORK", networkErrorKind(cause), true)
}

func validSubscriptionURL(u *url.URL) bool {
	return u != nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.User == nil
}

func subscriptionProxyURL(address string) (*url.URL, error) {
	u, err := url.Parse(address)
	if err != nil || u.Hostname() == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errSubscriptionDownload
	}
	switch u.Scheme {
	case "http", "https", "socks5", "socks5h":
		return u, nil
	}
	return nil, errSubscriptionDownload
}

// DNS 无需耗尽下载预算。为其它 DNS 和后续 TCP/TLS 留出时间。
func subscriptionLookupContext(ctx context.Context, serversRemaining int) (context.Context, context.CancelFunc) {
	budget := 2500 * time.Millisecond
	if deadline, ok := ctx.Deadline(); ok {
		budget = min(budget, time.Until(deadline)/time.Duration(serversRemaining+1))
	}
	return context.WithTimeout(ctx, budget)
}

// 保持 URL 的域名与 TLS 验证不变，只将解析得到的地址用于实际连接。
func subscriptionResolvedDial(ctx context.Context, network, address string, lookup subscriptionLookup, dial subscriptionDial) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return dial(ctx, network, net.JoinHostPort(ip.String(), port))
	}
	if strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") {
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	family := "ip"
	if strings.HasSuffix(network, "4") || strings.HasSuffix(network, "6") {
		family += network[len(network)-1:]
	}
	ips, err := lookup(ctx, family, host)
	if err != nil {
		return nil, err
	}
	for i, ip := range ips {
		budget := 3 * time.Second
		if deadline, ok := ctx.Deadline(); ok && len(ips)-i > 1 {
			budget = min(budget, max(250*time.Millisecond, time.Until(deadline)/time.Duration(len(ips)-i)))
		}
		attempt, stop := context.WithTimeout(ctx, budget)
		conn, dialErr := dial(attempt, network, net.JoinHostPort(ip.String(), port))
		stop()
		if dialErr == nil {
			return conn, nil
		}
		err = dialErr
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	if err == nil {
		err = &net.DNSError{Err: "没有地址记录", Name: host, IsNotFound: true}
	}
	return nil, err
}

// 内核 TUN 已启用时，Windows 使用同一物理网卡上的 DNS 和目标连接。
func subscriptionUplinkDNS(ctx context.Context, family, host string, servers []string, dial subscriptionDial) ([]netip.Addr, error) {
	var lookupError error
	for i, server := range servers {
		if _, err := netip.ParseAddr(server); err != nil {
			continue
		}
		resolver := net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return dial(ctx, network, net.JoinHostPort(server, "53"))
		}}
		lookup, cancel := subscriptionLookupContext(ctx, len(servers)-i)
		ips, err := resolver.LookupNetIP(lookup, family, host)
		cancel()
		if err == nil && len(ips) != 0 {
			return ips, nil
		}
		lookupError = err
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	if lookupError != nil {
		return nil, lookupError
	}
	return nil, failure("SUBSCRIPTION_NO_DNS", "物理网络没有提供可用的 DNS 解析结果", true)
}
