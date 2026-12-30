package coreadapter

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/ca"
)

func egressTLSTestServer(t *testing.T, host string, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), DNSNames: []string{host},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		BasicConstraintsValid: true, IsCA: true,
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	cert, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	if err := ca.AddCertificate(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert}))); err != nil {
		t.Fatal(err)
	}
	target := httptest.NewUnstartedServer(handler)
	target.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{cert}, PrivateKey: key}}}
	target.StartTLS()
	t.Cleanup(target.Close)
	return target
}

func TestIPSBProbeVerifiesHTTPSHostWithResolvedAddress(t *testing.T) {
	t.Cleanup(ca.ResetCertificate)
	const host = "api-ipv4.ip.sb"
	resolved := netip.MustParseAddr("192.0.2.7")
	var wrongRequests, validRequests atomic.Int32
	wrong := egressTLSTestServer(t, "unrelated.example", func(w http.ResponseWriter, _ *http.Request) {
		wrongRequests.Add(1)
		_, _ = io.WriteString(w, "8.8.8.8\n")
	})
	valid := egressTLSTestServer(t, host, func(w http.ResponseWriter, request *http.Request) {
		validRequests.Add(1)
		if request.Host != host || request.TLS.ServerName != host || request.URL.Path != "/ip" {
			t.Errorf("固定 TCP 地址不能修改 HTTPS Host、SNI 或路径：%s、%s、%s", request.Host, request.TLS.ServerName, request.URL.Path)
		}
		if request.UserAgent() != egressIPSBUserAgent {
			t.Errorf("IP.SB 请求缺少指定的 User-Agent：%q", request.UserAgent())
		}
		_, _ = io.WriteString(w, "8.8.4.4\n")
	})
	// 两次 CONNECT 都送往受控回环端点，避免使用外网或替换宿主上的网络配置。
	destinations := make(chan string, 8)
	port, accepted := egressHTTPProxyWithTarget(t, func(destination string) string {
		destinations <- destination
		switch destination {
		case host + ":443":
			return wrong.Listener.Addr().String()
		case netip.AddrPortFrom(resolved, 443).String():
			return valid.Listener.Addr().String()
		default:
			return ""
		}
	})
	proxy, err := adapter.ParseProxy(map[string]any{"name": "Chosen", "type": "http", "server": "127.0.0.1", "port": port})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	initial := EgressResult{Mode: "rule", Kind: "proxy"}
	first := lookupEgress(ctx, proxy, initial, ipv4EgressEndpoint)
	if first.Status != "error" || !strings.Contains(first.Error, "与目标域名不匹配") || strings.Contains(first.Error, "unrelated.example") {
		t.Fatalf("连接必须拒绝不匹配的可信证书：%+v", first)
	}
	resolvedHosts := []string{}
	route := directObservation{proxy: proxy, endpoint: ipv4EgressEndpoint,
		lookupAddresses: func(_ context.Context, hostname string) ([]netip.Addr, error) {
			resolvedHosts = append(resolvedHosts, hostname)
			return []netip.Addr{resolved}, nil
		}}
	result := route.lookup(ctx, initial)
	if len(resolvedHosts) != 1 || resolvedHosts[0] != host {
		t.Fatalf("物理接口应只解析 IP.SB 域名：%v", resolvedHosts)
	}
	if result.Status != "ok" || result.IP != "8.8.4.4" || result.CountryCode != "" || result.Mode != "rule" || result.Kind != "proxy" || result.Group != "Chosen" {
		t.Fatalf("固定地址应通过同一已选代理返回经过校验的出口：%+v", result)
	}
	if wrongRequests.Load() != 0 || validRequests.Load() != 1 || accepted.Load() != 2 || len(destinations) != 2 {
		t.Fatalf("出口检测请求次数不正确：错误证书 %d、正确证书 %d、代理连接 %d、目标 %d",
			wrongRequests.Load(), validRequests.Load(), accepted.Load(), len(destinations))
	}
	for _, want := range []string{host + ":443", netip.AddrPortFrom(resolved, 443).String()} {
		if got := <-destinations; got != want {
			t.Fatalf("代理目标错误：%q，预期 %q", got, want)
		}
	}
}
