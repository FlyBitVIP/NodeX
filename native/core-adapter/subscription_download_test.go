package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	D "github.com/miekg/dns"
)

func TestSubscriptionDownloadSeparateRoutesAndStatus(t *testing.T) {
	// 正在运行的订阅节点与系统代理不同；无论哪种下载路径都不得擅自使用节点。
	port, throughNode := egressHTTPProxy(t)
	config := fmt.Sprintf("proxies: [{name: A, type: http, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']", port)
	engine := featureEngine(t, config)
	generation := engine.generation
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "Nodex/QA" {
			t.Error("wrong subscription UA")
		}
		if names := r.Header.Values("sec-app-name"); len(names) != 1 || names[0] != "nodex" {
			t.Errorf("直连订阅缺少唯一的应用标识：%q", names)
		}
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/", http.StatusTemporaryRedirect)
			return
		}
		if r.URL.Path == "/denied" {
			w.WriteHeader(403)
			return
		}
		w.Header().Set("api-type", "fboard")
		w.Header().Set("Set-Cookie", "private=value")
		fmt.Fprint(w, "decoded content")
	}))
	defer server.Close()
	var throughSystem atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		throughSystem.Add(1)
		if r.URL.String() != server.URL+"/" || r.Header.Get("User-Agent") != "Nodex/QA" {
			t.Errorf("wrong proxied request %s", r.URL)
		}
		if names := r.Header.Values("sec-app-name"); len(names) != 1 || names[0] != "nodex" {
			t.Errorf("系统代理下载缺少唯一的应用标识：%q", names)
		}
		w.Header().Set("api-type", "fboard")
		fmt.Fprint(w, "decoded content")
	}))
	defer proxy.Close()
	target, _ := url.Parse(server.URL)
	proxyURL, _ := url.Parse(proxy.URL)
	for _, route := range []string{"direct", "system-proxy"} {
		opts := subscriptionDownloadOptions{URL: server.URL, UserAgent: "Nodex/QA", Route: route}
		got, err := fetchSubscription(context.Background(), target, opts,
			func(context.Context, *url.URL, subscriptionDownloadOptions) (*url.URL, error) { return proxyURL, nil },
			func(ctx context.Context, network, address string, _ subscriptionDownloadOptions) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, address)
			})
		if err != nil {
			t.Fatal(route, err)
		}
		result := got.(map[string]any)
		headers := result["headers"].(map[string]string)
		if result["text"] != "decoded content" || result["status"] != 200 || headers["api-type"] != "fboard" || len(headers) != 1 {
			t.Fatal(route, result)
		}
		if route == "direct" && throughSystem.Load() != 0 || route == "system-proxy" && throughSystem.Load() != 1 {
			t.Fatalf("route %s used system proxy %d times", route, throughSystem.Load())
		}
	}
	if throughNode.Load() != 0 {
		t.Fatal("subscription download used Mihomo's selected node as system proxy")
	}
	opts, _ := json.Marshal(subscriptionDownloadOptions{URL: server.URL + "/redirect", Route: "direct", UserAgent: "Nodex/QA"})
	got, err := engine.subscriptionDownload(string(opts))
	if err != nil || got.(map[string]any)["text"] != "decoded content" {
		t.Fatal(got, err)
	}
	opts, _ = json.Marshal(subscriptionDownloadOptions{URL: server.URL + "/denied", Route: "direct", UserAgent: "Nodex/QA"})
	got, err = engine.subscriptionDownload(string(opts))
	if err != nil || got.(map[string]any)["status"] != 403 {
		t.Fatal(got, err)
	}
	if engine.generation != generation {
		t.Fatal("subscription download restarted the core")
	}
}

func TestSubscriptionDownloadResolvesSystemProxyForEachRedirect(t *testing.T) {
	var requests atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if names := r.Header.Values("sec-app-name"); len(names) != 1 || names[0] != "nodex" {
			t.Errorf("代理重定向请求缺少唯一的应用标识：%q", names)
		}
		w.Header().Set("Location", "http://other.invalid/sub")
		w.WriteHeader(http.StatusFound)
	}))
	defer proxy.Close()
	target, _ := url.Parse("http://source.invalid/sub")
	proxyURL, _ := url.Parse(proxy.URL)
	got, err := fetchSubscription(context.Background(), target, subscriptionDownloadOptions{Route: "system-proxy"},
		func(_ context.Context, target *url.URL, _ subscriptionDownloadOptions) (*url.URL, error) {
			if target.Hostname() != "source.invalid" {
				t.Fatalf("redirect used the previously selected proxy: %s", target)
			}
			return proxyURL, nil
		}, func(ctx context.Context, network, address string, _ subscriptionDownloadOptions) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, address)
		})
	if err != nil || got.(map[string]any)["redirect"] != "http://other.invalid/sub" || requests.Load() != 1 {
		t.Fatal(got, err, requests.Load())
	}
	got, err = fetchSubscription(context.Background(), target, subscriptionDownloadOptions{Route: "system-proxy"},
		func(context.Context, *url.URL, subscriptionDownloadOptions) (*url.URL, error) { return nil, nil },
		func(context.Context, string, string, subscriptionDownloadOptions) (net.Conn, error) {
			t.Fatal("no system proxy must not dial again")
			return nil, nil
		})
	if got != nil || err == nil {
		t.Fatal(got, err)
	}
}

func TestSubscriptionDownloadTimeoutCancelsHeadersAndBody(t *testing.T) {
	for _, phase := range []string{"headers", "body"} {
		t.Run(phase, func(t *testing.T) {
			canceled := make(chan struct{})
			stop := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if phase == "body" {
					w.Header().Set("Content-Length", "10")
					fmt.Fprint(w, "partial")
					w.(http.Flusher).Flush()
				}
				select {
				case <-r.Context().Done():
					close(canceled)
				case <-stop:
				}
			}))
			defer server.Close()
			defer close(stop)
			started := time.Now()
			reply := featureCall(t, NewEngine(), "core.subscriptionDownload", subscriptionDownloadOptions{URL: server.URL, Route: "direct", Timeout: 200})
			if reply.OK || reply.Error.Code != "SUBSCRIPTION_TIMEOUT" || time.Since(started) > 2*time.Second {
				t.Fatalf("订阅下载未按设置超时：%+v，耗时 %v", reply, time.Since(started))
			}
			select {
			case <-canceled:
			case <-time.After(time.Second):
				t.Fatal("订阅超时未取消实际网络请求")
			}
		})
	}
}

func TestSubscriptionDownloadRejectsInvalidTimeout(t *testing.T) {
	engine := NewEngine()
	for _, timeout := range []int64{-1, appLimits.MaxSubscriptionTimeoutMS + 1} {
		reply := featureCall(t, engine, "core.subscriptionDownload", subscriptionDownloadOptions{URL: "http://127.0.0.1", Route: "direct", Timeout: timeout})
		if reply.OK || reply.Error.Code != "INVALID_REQUEST" {
			t.Fatalf("订阅下载接受了无效超时 %d：%+v", timeout, reply)
		}
	}
}

func TestSubscriptionDownloadReportsSafeNativeFailureReason(t *testing.T) {
	const privateURL = "http://fixture.invalid/private-token"
	target, err := url.Parse(privateURL)
	if err != nil {
		t.Fatal(err)
	}
	_, err = fetchSubscription(context.Background(), target, subscriptionDownloadOptions{Route: "direct"}, nil,
		func(context.Context, string, string, subscriptionDownloadOptions) (net.Conn, error) {
			return nil, &net.DNSError{Err: "private-token", Name: "fixture.invalid"}
		})
	reply := encodeReply(nil, err)
	if !strings.Contains(reply, "DNS 解析失败") || strings.Contains(reply, "private-token") {
		t.Fatalf("订阅请求应只返回可展示的失败原因：%s", reply)
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer server.Close()
	result := featureCall(t, NewEngine(), "core.subscriptionDownload", subscriptionDownloadOptions{URL: server.URL, Route: "direct"})
	if result.OK || result.Error == nil || result.Error.Message != "TLS 证书验证失败" {
		t.Fatalf("不受信任的证书应有明确原因：%+v", result)
	}
}

func TestSubscriptionDownloadPhysicalDNSLeavesTimeForSecondServer(t *testing.T) {
	var firstHits, secondHits atomic.Int32
	first := previewDNSFixture(t, "udp", func(D.ResponseWriter, *D.Msg) { firstHits.Add(1) })
	want := netip.MustParseAddr("192.0.2.42")
	second := previewDNSFixture(t, "udp", func(w D.ResponseWriter, query *D.Msg) {
		secondHits.Add(1)
		answer := new(D.Msg).SetReply(query)
		answer.Answer = []D.RR{&D.A{
			Hdr: D.RR_Header{Name: query.Question[0].Name, Rrtype: D.TypeA, Class: D.ClassINET, Ttl: 30},
			A:   net.IP(want.AsSlice()),
		}}
		_ = w.WriteMsg(answer)
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		switch addr {
		case "192.0.2.53:53":
			addr = first
		case "192.0.2.54:53":
			addr = second
		default:
			return nil, fmt.Errorf("未配置的 DNS：%s", addr)
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	ips, err := subscriptionUplinkDNS(ctx, "ip4", "subscription.invalid.", []string{"192.0.2.53", "192.0.2.54"}, dial)
	if err != nil || len(ips) != 1 || ips[0] != want || firstHits.Load() == 0 || secondHits.Load() == 0 {
		t.Fatalf("第一个 DNS 无应答时仍应从第二个取得地址：%v，错误 %v，查询次数 %d/%d", ips, err, firstHits.Load(), secondHits.Load())
	}
}
