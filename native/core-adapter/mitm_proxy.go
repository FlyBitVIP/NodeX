package coreadapter

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/netutil"
)

const (
	mitmUser        = "nodex"
	mitmMaxSessions = 24
	mitmMaxRecords  = 200
)

type mitmRecord struct {
	ID         uint64 `json:"id"`
	Time       string `json:"time"`
	Host       string `json:"host"`
	Method     string `json:"method"`
	Status     int    `json:"status"`
	DurationMS int64  `json:"durationMs"`
}

type mitmRecorder struct {
	mu       sync.Mutex
	sequence uint64
	records  [mitmMaxRecords]mitmRecord
	count    int
}

func (recording *mitmRecorder) add(target mitmTarget, method string, status int, started time.Time) {
	recording.mu.Lock()
	defer recording.mu.Unlock()
	recording.sequence++
	index := (recording.sequence - 1) % mitmMaxRecords
	recording.records[index] = mitmRecord{
		ID: recording.sequence, Time: started.UTC().Format(time.RFC3339Nano), Host: target.display(),
		Method: method, Status: status, DurationMS: time.Since(started).Milliseconds(),
	}
	recording.count = min(recording.count+1, mitmMaxRecords)
}

func (recording *mitmRecorder) list() []mitmRecord {
	recording.mu.Lock()
	defer recording.mu.Unlock()
	result := make([]mitmRecord, 0, recording.count)
	for i := uint64(0); i < uint64(recording.count); i++ {
		result = append(result, recording.records[(recording.sequence-1-i)%mitmMaxRecords])
	}
	return result
}

func (recording *mitmRecorder) clear() {
	recording.mu.Lock()
	defer recording.mu.Unlock()
	clear(recording.records[:])
	recording.count = 0
}

type mitmTunnelConn struct {
	net.Conn
	target mitmTarget
	raw    net.Conn
}

type mitmTunnelListener struct {
	accept chan *mitmTunnelConn
	addr   net.Addr
	ctx    context.Context
	cancel context.CancelFunc
}

func (listener *mitmTunnelListener) Accept() (net.Conn, error) {
	select {
	case conn := <-listener.accept:
		return conn, nil
	case <-listener.ctx.Done():
		return nil, net.ErrClosed
	}
}

func (listener *mitmTunnelListener) Close() error   { listener.cancel(); return nil }
func (listener *mitmTunnelListener) Addr() net.Addr { return listener.addr }

type mitmBufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (conn *mitmBufferedConn) Read(p []byte) (int, error) { return conn.reader.Read(p) }

type mitmProxy struct {
	listener  net.Listener
	cancel    context.CancelFunc
	ctx       context.Context
	password  string
	outer     *http.Server
	inner     *http.Server
	transport *http.Transport
	allowed   map[mitmTarget]bool
	ca        *x509.Certificate
	signer    *ecdsa.PrivateKey
	tunnels   *mitmTunnelListener
	activeMu  sync.Mutex
	active    map[net.Conn]bool
	records   *mitmRecorder
	closeOnce sync.Once
}

type mitmTargetKey struct{}

func mitmTransport() *http.Transport {
	return &http.Transport{
		DialContext:            (&net.Dialer{Timeout: 7 * time.Second}).DialContext,
		ForceAttemptHTTP2:      true,
		DisableCompression:     true,
		MaxIdleConns:           16,
		MaxIdleConnsPerHost:    2,
		MaxConnsPerHost:        mitmMaxSessions,
		IdleConnTimeout:        20 * time.Second,
		TLSHandshakeTimeout:    7 * time.Second,
		ResponseHeaderTimeout:  15 * time.Second,
		MaxResponseHeaderBytes: 128 << 10,
		// 走独立直连的 HTTPS，保持证书校验；不继承环境代理或 Mihomo 的全局配置。
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
	}
}

func newMitmProxy(hosts []string, ca *x509.Certificate, signer *ecdsa.PrivateKey, recording *mitmRecorder, transport *http.Transport) (*mitmProxy, error) {
	token := make([]byte, 24)
	if _, err := rand.Read(token); err != nil {
		return nil, err
	}
	raw, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	listener := netutil.LimitListener(raw, mitmMaxSessions)
	transport.TLSClientConfig.VerifyConnection = func(connection tls.ConnectionState) error {
		// 用户可以把这份 CA 放入本机信任库，但上游必须由独立的证书链验证。
		for _, chain := range connection.VerifiedChains {
			if len(chain) > 0 && !chain[len(chain)-1].Equal(ca) {
				return nil
			}
		}
		return errors.New("上游证书由 Nodex 调试证书签发")
	}
	proxy := &mitmProxy{
		listener: listener, ctx: ctx, cancel: cancel, password: base64.RawURLEncoding.EncodeToString(token),
		allowed: make(map[mitmTarget]bool, len(hosts)), ca: ca, signer: signer, active: make(map[net.Conn]bool),
		records: recording, transport: transport,
	}
	for _, host := range hosts {
		if target, ok := parseMitmTarget(host); ok {
			proxy.allowed[target] = true
		}
	}
	proxy.tunnels = &mitmTunnelListener{accept: make(chan *mitmTunnelConn), addr: listener.Addr(), ctx: ctx, cancel: cancel}
	baseContext := func(net.Listener) context.Context { return ctx }
	noOutput := log.New(io.Discard, "", 0)
	proxy.outer = &http.Server{
		Handler:           http.HandlerFunc(proxy.connect),
		BaseContext:       baseContext,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       5 * time.Second,
		WriteTimeout:      5 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          noOutput,
	}
	proxy.inner = &http.Server{
		Handler:           http.HandlerFunc(proxy.forward),
		BaseContext:       baseContext,
		ReadHeaderTimeout: 7 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       15 * time.Second,
		MaxHeaderBytes:    32 << 10,
		ErrorLog:          noOutput,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			return context.WithValue(ctx, mitmTargetKey{}, conn.(*mitmTunnelConn).target)
		},
		ConnState: func(conn net.Conn, state http.ConnState) {
			if state == http.StateClosed {
				proxy.removeTunnel(conn.(*mitmTunnelConn))
			}
		},
	}
	go func() { _ = proxy.inner.Serve(proxy.tunnels); proxy.stop() }()
	go func() { _ = proxy.outer.Serve(listener); proxy.stop() }()
	return proxy, nil
}

func (proxy *mitmProxy) stop() {
	proxy.closeOnce.Do(func() {
		proxy.cancel()
		_ = proxy.listener.Close()
		_ = proxy.outer.Close()
		// 先关闭 TLS 下层套接字，避免停用时等待客户端读取 close_notify。
		proxy.activeMu.Lock()
		for conn := range proxy.active {
			_ = conn.Close()
		}
		clear(proxy.active)
		proxy.activeMu.Unlock()
		_ = proxy.inner.Close()
		proxy.transport.CloseIdleConnections()
	})
}

func (proxy *mitmProxy) authorized(request *http.Request) bool {
	scheme, payload, present := strings.Cut(request.Header.Get("Proxy-Authorization"), " ")
	if !present || !strings.EqualFold(scheme, "Basic") || len(payload) > 128 {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		return false
	}
	defer clear(decoded)
	return subtle.ConstantTimeCompare(decoded, []byte(mitmUser+":"+proxy.password)) == 1
}

func (proxy *mitmProxy) connect(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodConnect {
		http.Error(writer, "只能通过 CONNECT 使用此调试代理", http.StatusMethodNotAllowed)
		return
	}
	if !proxy.authorized(request) {
		writer.Header().Set("Proxy-Authenticate", `Basic realm="Nodex HTTPS"`)
		http.Error(writer, "HTTPS 调试代理需要本次会话的账号和密码", http.StatusProxyAuthRequired)
		return
	}
	target, valid := parseMitmTarget(request.URL.Host)
	authority, hostValid := parseMitmTarget(request.Host)
	if !valid || !hostValid || target != authority || !proxy.allowed[target] || request.URL.User != nil ||
		request.URL.Scheme != "" || request.URL.Path != "" || request.URL.RawQuery != "" || request.ContentLength > 0 ||
		len(request.TransferEncoding) != 0 || !strings.Contains(request.URL.Host, ":") {
		http.Error(writer, "CONNECT 目标不在 HTTPS 调试名单中", http.StatusForbidden)
		return
	}
	leaf, err := issueMitmLeaf(proxy.ca, proxy.signer, target.host)
	if err != nil {
		http.Error(writer, "无法签发 HTTPS 调试证书", http.StatusServiceUnavailable)
		return
	}
	conn, buffered, err := http.NewResponseController(writer).Hijack()
	if err != nil {
		return
	}
	proxy.activeMu.Lock()
	if proxy.ctx.Err() != nil {
		proxy.activeMu.Unlock()
		_ = conn.Close()
		return
	}
	proxy.active[conn] = true
	proxy.activeMu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err = buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err == nil {
		err = buffered.Flush()
	}
	if err != nil {
		proxy.closeTunnel(conn)
		return
	}
	_ = conn.SetDeadline(time.Time{})
	config := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		NextProtos:   []string{"http/1.1"},
		Certificates: []tls.Certificate{leaf},
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			if !strings.EqualFold(hello.ServerName, target.host) {
				return nil, errors.New("TLS SNI 与 CONNECT 目标不同")
			}
			return nil, nil
		},
	}
	bufferedConn := &mitmBufferedConn{Conn: conn, reader: buffered.Reader}
	secured := tls.Server(bufferedConn, config)
	tunnel := &mitmTunnelConn{Conn: secured, target: target, raw: conn}
	select {
	case proxy.tunnels.accept <- tunnel:
	case <-proxy.ctx.Done():
		proxy.closeTunnel(conn)
	}
}

func (proxy *mitmProxy) closeTunnel(conn net.Conn) {
	proxy.activeMu.Lock()
	delete(proxy.active, conn)
	proxy.activeMu.Unlock()
	_ = conn.Close()
}

func (proxy *mitmProxy) removeTunnel(conn *mitmTunnelConn) {
	proxy.closeTunnel(conn.raw)
}

type mitmStatusWriter struct {
	http.ResponseWriter
	status int
}

func (writer *mitmStatusWriter) Unwrap() http.ResponseWriter { return writer.ResponseWriter }
func (writer *mitmStatusWriter) WriteHeader(status int) {
	if status >= 200 {
		writer.status = status
	}
	writer.ResponseWriter.WriteHeader(status)
}

func (proxy *mitmProxy) forward(writer http.ResponseWriter, request *http.Request) {
	from := time.Now()
	target := request.Context().Value(mitmTargetKey{}).(mitmTarget)
	host, valid := parseMitmTarget(request.Host)
	if !valid || target != host || request.URL.IsAbs() || request.URL.Host != "" || request.URL.User != nil {
		http.Error(writer, "HTTPS 请求目标与已授权域名不同", http.StatusMisdirectedRequest)
		return
	}
	if request.Header.Get("Upgrade") != "" {
		http.Error(writer, "此调试代理不处理协议升级", http.StatusBadRequest)
		return
	}
	switch request.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch, http.MethodOptions:
	default:
		http.Error(writer, "不支持此 HTTP 方法", http.StatusMethodNotAllowed)
		return
	}
	report := &mitmStatusWriter{ResponseWriter: writer, status: http.StatusOK}
	forward := httputil.ReverseProxy{
		Transport: proxy.transport,
		Rewrite: func(request *httputil.ProxyRequest) {
			request.Out.URL.Scheme = "https"
			request.Out.URL.Host = target.authority()
			request.Out.Host = target.authority()
			request.Out.Header.Del("Proxy-Authorization")
		},
		ErrorHandler: func(writer http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(writer, "上游 HTTPS 连接失败", http.StatusBadGateway)
		},
		ErrorLog: proxy.inner.ErrorLog,
	}
	forward.ServeHTTP(report, request)
	proxy.records.add(target, request.Method, report.status, from)
}
