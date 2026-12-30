//go:build with_gvisor

package coreadapter

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// 用真实 HTTP Provider 与 Geo 请求同时占用资源。系统停止必须先释放网卡和
// 本地端口，最后一个更新（无论成功或失败）才可销毁仍被使用的 Provider。
func TestAppleTunnelStopDuringResourceUpdate(t *testing.T) {
	for _, platform := range []string{"macOS", "iOS"} {
		t.Run(platform, func(t *testing.T) { testMobileTunnelShutdown(t, platform, true) })
	}
}

// 模拟 Android 在等待系统网卡期间启动了两个资源下载，随后建卡失败。
// 此时没有 TUN 可清理，但已开放的本地监听和已建立的代理连接仍须立即释放。
func TestAndroidTunnelStopDuringResourceUpdate(t *testing.T) {
	t.Run("establish-failed", func(t *testing.T) { testMobileTunnelShutdown(t, "android", false) })
	if runtime.GOOS != "android" {
		// 桌面测试宿主的 stopTun 也会归还内存网卡，可额外验证已有网卡时的停机顺序。
		t.Run("connected", func(t *testing.T) { testMobileTunnelShutdown(t, "android", true) })
	}
}

func testMobileTunnelShutdown(t *testing.T, platform string, withDevice bool) {
	var updating atomic.Bool
	type gate struct {
		ready chan struct{}
		done  chan struct{}
	}
	geo := &gate{make(chan struct{}, 1), make(chan struct{})}
	provider := &gate{make(chan struct{}, 1), make(chan struct{})}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !updating.Load() {
			fmt.Fprint(w, "proxies: [{name: Local, type: socks5, server: 127.0.0.1, port: 9999}]\n")
			return
		}
		active := provider
		if r.URL.Path == "/asn" {
			active = geo
		}
		select {
		case active.ready <- struct{}{}:
		default:
		}
		<-active.done
		if active == geo {
			_, _ = w.Write(minimalGeoDatabase("apple-stop"))
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer upstream.Close()
	releaseGeo := sync.OnceFunc(func() { close(geo.done) })
	releaseProvider := sync.OnceFunc(func() { close(provider.done) })
	defer releaseGeo()
	defer releaseProvider()
	config := fmt.Sprintf("proxy-providers: {remote: {type: http, url: '%s/provider', interval: 0}}\n"+
		"geox-url: {asn: '%s/asn'}\nrules: ['MATCH,DIRECT']\n", upstream.URL, upstream.URL)
	e := featureEngine(t, config)
	business := connectSocks(t, startEcho(t), e.port)
	defer business.Close()
	assertEcho(t, business, "before-stop")
	stop := e.stopApplePacketTunnel
	var deviceClosed func() bool
	if platform == "android" {
		stop = func() error {
			if runtime.GOOS == "android" {
				_, err := e.invoke("core.stop", "{}")
				return err
			}
			// 非 Android 宿主直接调用相同的锁内路径，不需要设备授权。
			e.mu.Lock()
			defer e.mu.Unlock()
			e.waitForRetirementLocked()
			return e.stopMobileSessionLocked()
		}
	}
	if withDevice {
		writer := &packetTestWriter{packets: make(chan []byte, 8)}
		device, err := e.newPacketDeviceForPlatform(writer, platform == "iOS")
		if err != nil {
			t.Fatal(err)
		}
		if !activePacketDevice.CompareAndSwap(nil, device) {
			device.Close()
			t.Fatal("测试前已有 PacketFlow")
		}
		defer stopPacketFlow()
		deviceClosed = device.closed.Load
	}
	updating.Store(true)
	start := func(id string, target *gate) func() {
		t.Helper()
		reply := make(chan Reply, 1)
		go func() { reply <- featureCall(t, e, "resources.update", map[string]string{"id": id}) }()
		select {
		case <-target.ready:
		case result := <-reply:
			t.Fatalf("%s 未进入下载：%+v", id, result.Error)
		case <-time.After(4 * time.Second):
			t.Fatalf("%s 未接到更新请求", id)
		}
		return func() {
			t.Helper()
			select {
			case result := <-reply:
				if result.Error == nil || result.Error.Code != "STALE_OPERATION" {
					t.Fatalf("%s 应退出原会话：%+v", id, result)
				}
			case <-time.After(4 * time.Second):
				t.Fatalf("%s 未退出", id)
			}
		}
	}
	waitGeo := start("geo:ASN", geo)
	waitProvider := start("proxy:remote", provider)
	if runtime.GOOS != "android" {
		if result := featureCall(t, e, "core.stop", struct{}{}); result.Error == nil ||
			result.Error.Code != "RESOURCE_BUSY" || deviceClosed != nil && !packetFlowActive() {
			t.Fatal("其他平台普通停止操作的忙碌保护发生了变化")
		}
	}
	for range 2 {
		if err := stop(); err != nil {
			t.Fatal(err)
		}
	}
	if packetFlowActive() || deviceClosed != nil && !deviceClosed() || e.state != "stopping" || e.mixedTCP != nil ||
		e.mixedUDP != nil || e.dnsListener != nil || e.current == nil || e.resourceUpdates != 2 {
		t.Fatal("系统停止未归还监听，或过早销毁了资源")
	}
	_ = business.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := business.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
		t.Fatalf("原代理连接未立即关闭：%v", err)
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", e.port))
	if err != nil {
		t.Fatalf("停止后原代理端口仍被占用：%v", err)
	}
	listener.Close()
	if result := featureCall(t, e, "resources.update", map[string]string{"id": "geo:MMDB"}); result.Error == nil ||
		result.Error.Code != "RESOURCE_BUSY" {
		t.Fatal("停机期间允许接收新的资源任务")
	}
	if result := featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "new"}); result.Error == nil ||
		result.Error.Code != "RESOURCE_BUSY" {
		t.Fatal("旧资源尚未退场就允许启动新会话")
	}
	first, last := func() { releaseGeo(); waitGeo() }, func() { releaseProvider(); waitProvider() }
	if platform == "iOS" {
		first, last = last, first
	}
	first()
	if e.state != "stopping" || e.current == nil || e.resourceUpdates != 1 {
		t.Fatal("仍有资源在更新，不能提前关闭")
	}
	last()
	if e.state != "stopped" || e.current != nil || e.resourceUpdates != 0 {
		t.Fatal("所有更新结束后内核没有完整停止")
	}
	if result := featureCall(t, e, "core.start", StartOptions{Config: "rules: ['MATCH,DIRECT']", Revision: "new"}); !result.OK {
		t.Fatalf("停机后不能重新连接：%+v", result.Error)
	}
	if err := stop(); err != nil || e.state != "stopped" {
		t.Fatalf("无更新的下一次停止失败：%v", err)
	}
}
