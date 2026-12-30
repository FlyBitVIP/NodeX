package coreadapter

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func mitmTestClient(t *testing.T, proxy *mitmProxy, ca *x509.Certificate, useCredentials bool) *http.Client {
	t.Helper()
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	uri := &url.URL{Scheme: "http", Host: proxy.listener.Addr().String()}
	if useCredentials {
		uri.User = url.UserPassword(mitmUser, proxy.password)
	}
	transport := &http.Transport{Proxy: http.ProxyURL(uri), TLSClientConfig: &tls.Config{RootCAs: roots}}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 5 * time.Second}
}

func mitmTestOpen(t *testing.T, proxy *mitmProxy, target string, serverName string) (*tls.Conn, error) {
	t.Helper()
	raw, err := net.DialTimeout("tcp", proxy.listener.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	_ = raw.SetDeadline(time.Now().Add(5 * time.Second))
	auth := base64.StdEncoding.EncodeToString([]byte(mitmUser + ":" + proxy.password))
	if _, err := fmt.Fprintf(raw, "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: Basic %s\r\n\r\n", target, target, auth); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(raw)
	response, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT 未建立：%v, %v", response, err)
	}
	serverRoot := x509.NewCertPool()
	serverRoot.AddCert(proxy.ca)
	secure := tls.Client(&mitmBufferedConn{Conn: raw, reader: reader}, &tls.Config{ServerName: serverName, RootCAs: serverRoot})
	return secure, secure.Handshake()
}

func TestMitmLoopbackBoundsAuthorityTrustAndRecords(t *testing.T) {
	debugAnchor, debugSigner, err := generateMitmCA(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	debugCA, err := x509.ParseCertificate(debugAnchor)
	if err != nil {
		t.Fatal(err)
	}
	originAnchor, originSigner, err := generateMitmCA(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	originCA, err := x509.ParseCertificate(originAnchor)
	if err != nil {
		t.Fatal(err)
	}
	originLeaf, err := issueMitmLeaf(originCA, originSigner, "localhost")
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	origin := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		input, _ := io.ReadAll(req.Body)
		if req.Method != http.MethodPost || req.URL.Path != "/private" || req.URL.Query().Get("user") != "hidden-user" ||
			req.Header.Get("Authorization") != "Bearer hidden-token" || req.Header.Get("Cookie") != "hidden-cookie=1" ||
			req.Header.Get("Proxy-Authorization") != "" || string(input) != "hidden-body" {
			t.Error("授权请求的路径、数据或头部没有正常转发")
		}
		w.Header().Set("Set-Cookie", "hidden-response=x")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "upstream-response")
	}))
	origin.TLS = &tls.Config{Certificates: []tls.Certificate{originLeaf}}
	origin.StartTLS()
	t.Cleanup(origin.Close)
	_, port, _ := net.SplitHostPort(origin.Listener.Addr().String())
	target := net.JoinHostPort("localhost", port)
	capture := &mitmRecorder{}
	transport := mitmTransport()
	transport.TLSClientConfig.RootCAs = x509.NewCertPool()
	transport.TLSClientConfig.RootCAs.AddCert(originCA)
	proxy, err := newMitmProxy([]string{target}, debugCA, debugSigner, capture, transport)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(proxy.stop)
	host, _, _ := net.SplitHostPort(proxy.listener.Addr().String())
	if host != "127.0.0.1" {
		t.Fatalf("调试监听未绑定回环：%s", host)
	}
	authorized := mitmTestClient(t, proxy, debugCA, true)
	request, err := http.NewRequest(http.MethodPost, "https://"+target+"/private?user=hidden-user", strings.NewReader("hidden-body"))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer hidden-token")
	request.Header.Set("Cookie", "hidden-cookie=1")
	response, err := authorized.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if err != nil || string(body) != "upstream-response" || response.StatusCode != http.StatusCreated {
		t.Fatalf("实际 HTTPS 调试失败：%d, %s, %v", response.StatusCode, body, err)
	}
	records := capture.list()
	if len(records) != 1 || records[0].Status != http.StatusCreated || records[0].Host != target || records[0].Method != http.MethodPost {
		t.Fatalf("调试记录异常：%+v", records)
	}
	serialized, _ := json.Marshal(records)
	if strings.Contains(string(serialized), "hidden") || strings.Contains(string(serialized), "/private") {
		t.Fatal("调试记录保留了请求或响应的敏感数据")
	}
	withoutCredentials := mitmTestClient(t, proxy, debugCA, false)
	if _, err := withoutCredentials.Get("https://" + target); err == nil || !strings.Contains(err.Error(), "Proxy Authentication Required") {
		t.Fatalf("无会话凭据的 CONNECT 未拒绝：%v", err)
	}
	if _, err := authorized.Get("https://unselected.invalid:" + port); err == nil || !strings.Contains(err.Error(), "Forbidden") {
		t.Fatalf("非名单域名未拒绝：%v", err)
	}
	if unexpected, err := mitmTestOpen(t, proxy, target, "other.invalid"); err == nil {
		_ = unexpected.Close()
		t.Fatal("不一致的 TLS SNI 已通过")
	}
	if unexpected, err := mitmTestOpen(t, proxy, target, target[:strings.LastIndex(target, ":")]); err != nil {
		t.Fatal(err)
	} else {
		defer unexpected.Close()
		if _, err := io.WriteString(unexpected, "GET / HTTP/1.1\r\nHost: unselected.invalid\r\nConnection: close\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		got, err := http.ReadResponse(bufio.NewReader(unexpected), nil)
		if err != nil || got.StatusCode != http.StatusMisdirectedRequest {
			t.Fatalf("不一致的内层 HTTP Host 未拒绝：%v, %v", got, err)
		}
		_ = got.Body.Close()
	}
	if calls.Load() != 1 {
		t.Fatalf("拒绝的 CONNECT 请求接触了源站：%d", calls.Load())
	}
	untrustedTransport := mitmTransport()
	untrustedTransport.TLSClientConfig.RootCAs = x509.NewCertPool()
	untrusted, err := newMitmProxy([]string{target}, debugCA, debugSigner, capture, untrustedTransport)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(untrusted.stop)
	noOriginTrust := mitmTestClient(t, untrusted, debugCA, true)
	got, err := noOriginTrust.Get("https://" + target)
	if err != nil || got.StatusCode != http.StatusBadGateway {
		t.Fatalf("上游证书校验错误未返回：%v, %v", got, err)
	}
	_ = got.Body.Close()
	if calls.Load() != 1 {
		t.Fatal("上游证书校验失败后仍转发了明文请求")
	}
	active, err := mitmTestOpen(t, proxy, target, "localhost")
	if err != nil {
		t.Fatal(err)
	}
	proxy.stop()
	if _, err := active.Read(make([]byte, 1)); err == nil {
		t.Fatal("停用后已建立的调试会话仍能读取")
	}
	if raw, err := net.DialTimeout("tcp", proxy.listener.Addr().String(), time.Second); err == nil {
		_ = raw.Close()
		t.Fatal("停用后调试端口仍监听")
	}
}

func TestMitmCommandsProtectPrivateKeyAndRotateSessionCredentials(t *testing.T) {
	if !mitmPlatformSupported {
		t.Skip("当前平台未启用本机 HTTPS 调试能力")
	}
	engine := NewEngine()
	// 这些命令不初始化 Mihomo/系统代理；仅测试独立调试功能。
	engine.dataDir = filepath.Join(t.TempDir(), "core")
	if err := os.Mkdir(engine.dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	invoke := func(method string, payload string) any {
		t.Helper()
		result, err := engine.invoke(method, payload)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if mitmUsesHostKey() {
		key := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
		invoke("mitm.key.setup", fmt.Sprintf(`{"key":%q}`, key))
	}
	configured := invoke("mitm.configure", `{"hosts":["LoCaLhOsT:8443", "localhost:8443", "example.com.:443"]}`).(mitmStatus)
	if !configured.Supported || configured.Enabled || strings.Join(configured.Hosts, ",") != "localhost:8443,example.com" {
		t.Fatalf("域名规范化异常：%+v", configured)
	}
	if _, err := engine.invoke("mitm.configure", `{"hosts":["*.example.com"]}`); err == nil {
		t.Fatal("调试域名允许通配符")
	}
	certificate := invoke("mitm.certificate", "{}").(mitmCertificate)
	contents, err := os.ReadFile(certificate.Path)
	if err != nil {
		t.Fatal(err)
	}
	exported, remaining := pem.Decode(contents)
	if exported == nil || exported.Type != "CERTIFICATE" || len(remaining) != 0 || string(contents) != certificate.PEM {
		t.Fatal("导出文件没有仅包含公开 PEM 证书")
	}
	settings, err := loadMitmSettings(engine.dataDir)
	if err != nil || len(settings.ProtectedKey) == 0 {
		t.Fatal("没有保存受保护私钥")
	}
	if runtime.GOOS == "linux" {
		file, err := os.Stat(mitmSettingsPath(engine.dataDir))
		if err != nil || file.Mode().Perm() != 0600 {
			t.Fatal("Linux 调试设置没有限定为当前用户 0600 私有文件")
		}
	} else if _, err := x509.ParsePKCS8PrivateKey(settings.ProtectedKey); err == nil {
		t.Fatal("应通过平台密钥封装保存 CA 私钥")
	}
	clear(settings.ProtectedKey)
	first := invoke("mitm.set", `{"enabled":true}`).(mitmStatus)
	t.Cleanup(func() { _, _ = engine.invoke("mitm.set", `{"enabled":false}`) })
	if !first.Enabled || first.ProxyUser != mitmUser || first.ProxyPassword == "" || engine.state != "stopped" {
		t.Fatal("调试没有独立启用")
	}
	if _, err := engine.invoke("mitm.certificate", `{"renew":true}`); err == nil {
		t.Fatal("运行中允许替换 CA")
	}
	if _, err := engine.invoke("mitm.configure", `{"hosts":["other.example"]}`); err == nil {
		t.Fatal("运行中允许替换授权名单")
	}
	if stopped := invoke("mitm.set", `{"enabled":false}`).(mitmStatus); stopped.Enabled || stopped.ProxyPassword != "" {
		t.Fatal("已停止的会话保留了代理凭据")
	}
	second := invoke("mitm.set", `{"enabled":true}`).(mitmStatus)
	if second.ProxyPassword == first.ProxyPassword {
		t.Fatal("重新启用了上次会话的代理密码")
	}
}

func TestMitmKeyWrapCannotBeReopenedWithDifferentKeyOrAlteredCiphertext(t *testing.T) {
	key := &mitmKeyState{set: true}
	copy(key.value[:], bytes.Repeat([]byte{19}, 32))
	sample := []byte("fixture CA private key")
	protected, err := key.wrap(sample)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(protected, sample) {
		t.Fatal("封装文件包含明文私钥")
	}
	again, err := key.wrap(sample)
	if err != nil || bytes.Equal(protected, again) {
		t.Fatal("每次封装应使用独立的随机 nonce")
	}
	opened, err := key.unwrap(protected)
	if err != nil || !bytes.Equal(opened, sample) {
		t.Fatalf("不能使用原钥匙串密钥恢复私钥：%v", err)
	}
	another := *key
	another.value[0]++
	if _, err := another.unwrap(protected); err == nil {
		t.Fatal("错误钥匙串密钥解开了私钥")
	}
	protected[len(protected)-1] ^= 1
	if _, err := key.unwrap(protected); err == nil {
		t.Fatal("已修改的密文通过鉴别")
	}
}

func TestMitmRecorderBoundAndClear(t *testing.T) {
	recorder := &mitmRecorder{}
	target := mitmTarget{host: "localhost", port: "443"}
	for range mitmMaxRecords + 10 {
		recorder.add(target, http.MethodGet, http.StatusOK, time.Now())
	}
	got := recorder.list()
	if len(got) != mitmMaxRecords || got[0].ID != mitmMaxRecords+10 || got[len(got)-1].ID != 11 {
		t.Fatalf("记录未限制或未按最新请求排序：%d", len(got))
	}
	recorder.clear()
	if len(recorder.list()) != 0 {
		t.Fatal("调试记录没有清空")
	}
}
