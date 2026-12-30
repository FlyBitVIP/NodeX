package coreadapter

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"slices"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/common/utils"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
)

// 客户端调度普通测速。内核在开始拨号后单独计时，并丢弃旧配置的结果。
func (e *Engine) delay(payload string) (any, error) {
	var options struct {
		Name               string `json:"name"`
		URL                string `json:"url"`
		Timeout            int    `json:"timeout"`
		ExpectedRevision   string `json:"expectedRevision"`
		ExpectedInstanceID string `json:"expectedInstanceId"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	e.mu.Lock()
	if options.ExpectedInstanceID != "" && options.ExpectedInstanceID != e.instanceID {
		e.mu.Unlock()
		return nil, failure("STALE_OPERATION", "测速内核已切换，请刷新节点列表", true)
	}
	if e.state != "running" {
		e.mu.Unlock()
		return nil, failure("NOT_RUNNING", "请先连接后测速", false)
	}
	if options.ExpectedRevision != "" && options.ExpectedRevision != e.revision {
		e.mu.Unlock()
		return nil, failure("STALE_OPERATION", "测速配置已切换，请刷新节点列表", true)
	}
	generation := e.generation
	proxy := allProxies()[options.Name]
	options.URL, options.Timeout = e.settings.testParameters(options.URL, options.Timeout)
	e.mu.Unlock()
	if err := validateTestURL(options.URL); err != nil {
		return nil, err
	}
	if proxy == nil {
		err := failure("NODE_NOT_FOUND", "节点不在当前已应用配置中："+options.Name, false)
		e.appendLog("warning", redactLog(err.Error()))
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(options.Timeout)*time.Millisecond)
	defer cancel()
	value, err := measureNodeDelay(ctx, proxy, options.URL)
	e.mu.Lock()
	stale := e.state != "running" || e.generation != generation
	if !stale {
		stale = allProxies()[options.Name] != proxy
	}
	e.mu.Unlock()
	if stale {
		return nil, failure("STALE_OPERATION", "测速期间连接配置发生变化，请重新测速", true)
	}
	if err != nil {
		code := "DELAY_FAILED"
		kind := networkErrorKind(err)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || kind == "连接超时" {
			code = "DELAY_TIMEOUT"
			if kind == "连接或协议错误" {
				kind = "连接超时"
			}
		}
		message := fmt.Sprintf("节点 %s 测速失败（%s）：%s", options.Name, kind, redactLog(err.Error()))
		e.appendLog("warning", message)
		return nil, failure(code, message, true)
	}
	return map[string]any{"name": options.Name, "delay": value, "url": options.URL}, nil
}

// 发布静态节点或 provider 成员前保存单次测速配置，避免重复解析 YAML。
// 普通转发、自动组健康检查和长连接使用运行中的节点实例。
func installDelayProbe(p *adapter.Proxy, raw map[string]any, tunnel C.Tunnel) {
	info, kind := p.ProxyInfo(), p.Type()
	quic := kind == C.Hysteria2 || kind == C.Tuic
	if !quic && kind != C.AnyTLS && !info.TFO {
		return
	}
	base, ok := p.Adapter().(interface{ DialOptions() []dialer.Option })
	host, _, err := net.SplitHostPort(p.Addr())
	if !ok || err != nil || host == "" {
		return
	}
	m, err := canonicalPreviewMapping(raw)
	if err != nil || (quic && (nonemptyPreviewValue(m["realm-opts"]) || nonemptyPreviewValue(m["ports"]) || info.DialerProxy != "")) {
		return
	}
	// 与诊断一样使用全新连接，避免半开复用会话、延迟到首包才拨号的 TFO 影响单节点结果。
	if kind == C.AnyTLS {
		m["disable-reuse"], m["min-idle-session"] = true, 0
	}
	m["tfo"] = false
	opts := append(slices.Clone(base.DialOptions()), dialer.WithTFO(false))
	host = entryDomainKey(host)
	_, literalErr := netip.ParseAddr(host)
	p.NodexNewDelayProbe = func() (C.Proxy, func(), error) {
		options := []adapter.ProxyOption{adapter.WithTunnelForAPI(tunnel), adapter.WithProviderName(info.ProviderName)}
		var udp *diagnosisQUICDialer
		// DialerForAPI 优先于 dialer-proxy，直接指定它会绕过链式代理。
		if info.DialerProxy == "" && !nonemptyPreviewValue(m["dialer-proxy"]) {
			var wire C.Dialer = dialer.NewDialer(opts...)
			if quic {
				udp = &diagnosisQUICDialer{Dialer: wire}
				wire = udp
			} else if literalErr != nil {
				wire = &nodeRetryWire{Dialer: wire, host: host}
			}
			options = append(options, adapter.WithDialerForAPI(wire))
		}
		probe, err := adapter.ParseProxy(maps.Clone(m), options...)
		closeProbe := func() {
			if probe != nil {
				_ = probe.Close()
			}
			if udp != nil {
				udp.close()
			}
		}
		if err != nil || probe.Name() != p.Name() || probe.Type() != kind || probe.Addr() != p.Addr() || probe.ProxyInfo().DialerProxy != info.DialerProxy {
			closeProbe()
			return nil, nil, failure("INVALID_CONFIG", "无法按当前节点配置建立独立测速连接", false)
		}
		if fresh, ok := probe.(*adapter.Proxy); ok && !quic && literalErr != nil && info.DialerProxy == "" {
			fresh.ProxyAdapter = &retryNodeAdapter{ProxyAdapter: fresh.Adapter(), host: host, opts: opts}
		}
		return probe, closeProbe, nil
	}
}

func measureNodeDelay(ctx context.Context, proxy C.Proxy, url string) (uint16, error) {
	active, ok := proxy.(*adapter.Proxy)
	if !ok || isGroup(proxy.Type()) {
		return proxy.URLTest(ctx, url, utils.IntRanges[uint16]{})
	}
	return active.NodexMeasureDelay(url, func() (uint16, error) {
		if active.NodexNewDelayProbe != nil {
			fresh, release, err := active.NodexNewDelayProbe()
			if err != nil {
				return 0, err
			}
			defer release()
			proxy = fresh
		}
		return previewURLTest(ctx, proxy, url, adapter.UnifiedDelay.Load())
	})
}

func networkErrorKind(err error) string {
	// 多轮建连会合并返回错误，后续刷新失败不能覆盖最先发生的错误。
	if joined, ok := err.(interface{ Unwrap() []error }); ok && len(joined.Unwrap()) > 0 {
		return networkErrorKind(joined.Unwrap()[0])
	}
	var dnsError *net.DNSError
	var unknownAuthority x509.UnknownAuthorityError
	var hostnameError x509.HostnameError
	var invalidCert x509.CertificateInvalidError
	var networkError net.Error
	switch {
	case errors.As(err, &dnsError), errors.Is(err, resolver.ErrIPNotFound):
		return "DNS 解析失败"
	case errors.As(err, &unknownAuthority), errors.As(err, &hostnameError), errors.As(err, &invalidCert):
		return "TLS 证书验证失败"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &networkError) && networkError.Timeout():
		return "连接超时"
	default:
		return "连接或协议错误"
	}
}
