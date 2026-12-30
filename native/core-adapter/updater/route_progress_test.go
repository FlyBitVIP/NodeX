package updater

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func readDownloadProgress(t *testing.T, id string) transferStatus {
	t.Helper()
	payload, err := json.Marshal(map[string]string{"id": id})
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		OK   bool           `json:"ok"`
		Data transferStatus `json:"data"`
	}
	if err := json.Unmarshal([]byte(Progress(string(payload))), &reply); err != nil || !reply.OK {
		t.Fatalf("无法读取下载进度：%v", err)
	}
	return reply.Data
}

func TestPackageUsesSelectedProxyAndReportsFallbackProgress(t *testing.T) {
	for _, failProxy := range []bool{false, true} {
		t.Run(strconv.FormatBool(failProxy), func(t *testing.T) {
			manifest, options, key, data := fixture(t)
			var raw []byte
			var manifests, proxied, direct atomic.Int32
			resumeProxy := make(chan struct{})
			resumeDirect := make(chan struct{})
			enteredDirect := make(chan struct{})
			proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				proxied.Add(1)
				w.Header().Set("Content-Length", strconv.Itoa(len(data)))
				_, _ = w.Write(data[:8])
				w.(http.Flusher).Flush()
				select {
				case <-resumeProxy:
					if !failProxy {
						_, _ = w.Write(data[8:])
					}
				case <-r.Context().Done():
				}
			}))
			defer proxyServer.Close()
			origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/manifest" {
					manifests.Add(1)
					_, _ = w.Write(raw)
					return
				}
				direct.Add(1)
				close(enteredDirect)
				select {
				case <-resumeDirect:
					_, _ = w.Write(data)
				case <-r.Context().Done():
				}
			}))
			defer origin.Close()
			manifest.PackageURL = origin.URL + "/package"
			raw = sign(t, manifest, key)
			options.URL, options.AllowHTTP = origin.URL+"/manifest", true
			options.progress = &downloadProgress{id: "fixture-1", status: transferStatus{Active: true}}
			activeDownload.Store(options.progress)
			defer activeDownload.Store(nil)
			options.downloadRoute = func(string) DownloadRoute {
				return DownloadRoute{ProxyDial: func(ctx context.Context, network, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, network, proxyServer.Listener.Addr().String())
				}}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			dir := t.TempDir()
			done := make(chan error, 1)
			go func() {
				_, err := download(ctx, options, dir)
				done <- err
			}()
			for {
				status := readDownloadProgress(t, "fixture-1")
				if status.ReceivedBytes > 0 {
					if !status.Active || status.ReceivedBytes != 8 || status.TotalBytes != manifest.Size || status.Route != "proxy" {
						t.Fatalf("代理进度不准确：%+v", status)
					}
					break
				}
				select {
				case err := <-done:
					t.Fatalf("代理进度尚未出现便结束：%v", err)
				case <-ctx.Done():
					t.Fatal("等待代理下载超时")
				case <-time.After(time.Millisecond):
				}
			}
			if status := readDownloadProgress(t, "other-download"); status != (transferStatus{}) {
				t.Fatalf("返回了其他任务的进度：%+v", status)
			}
			close(resumeProxy)
			if failProxy {
				select {
				case <-enteredDirect:
				case <-ctx.Done():
					t.Fatal("没有回退至直连下载")
				}
				if status := readDownloadProgress(t, "fixture-1"); !status.Active || status.Route != "direct" ||
					status.TotalBytes != manifest.Size || status.ReceivedBytes != 0 {
					t.Fatalf("直连回退未重置进度：%+v", status)
				}
				close(resumeDirect)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if manifests.Load() != 1 || proxied.Load() != 1 || (direct.Load() == 1) != failProxy {
				t.Fatalf("请求路径不正确：清单 %d、代理 %d、直连 %d", manifests.Load(), proxied.Load(), direct.Load())
			}
			if _, err := prepare(options, dir); err != nil {
				t.Fatalf("下载完成后验证失败：%v", err)
			}
		})
	}
}

func TestTUNDownloadUsesOnlySystemRoute(t *testing.T) {
	manifest, options, key, data := fixture(t)
	var raw []byte
	var packages atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/manifest" {
			_, _ = w.Write(raw)
			return
		}
		packages.Add(1)
		_, _ = w.Write(data)
	}))
	defer server.Close()
	manifest.PackageURL = server.URL + "/package"
	raw = sign(t, manifest, key)
	options.URL, options.AllowHTTP = server.URL+"/manifest", true
	options.progress = &downloadProgress{id: "tun-test"}
	options.downloadRoute = func(string) DownloadRoute {
		return DownloadRoute{System: true, ProxyDial: func(context.Context, string, string) (net.Conn, error) {
			t.Error("TUN 模式不应建立显式代理连接")
			return nil, context.Canceled
		}}
	}
	if _, err := download(context.Background(), options, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if packages.Load() != 1 || options.progress.status.Route != "system" {
		t.Fatalf("TUN 下载路径不正确：%+v", options.progress.status)
	}
}

func TestProxyTimeoutReservesTimeForDirectFallback(t *testing.T) {
	manifest, options, key, data := fixture(t)
	var raw []byte
	var proxyRequests, directRequests atomic.Int32
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyRequests.Add(1)
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		_, _ = w.Write(data[:8])
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer proxyServer.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/manifest" {
			_, _ = w.Write(raw)
			return
		}
		directRequests.Add(1)
		_, _ = w.Write(data)
	}))
	defer origin.Close()
	manifest.PackageURL = origin.URL + "/package"
	options.URL, options.AllowHTTP = origin.URL+"/manifest", true
	raw = sign(t, manifest, key)
	options.downloadRoute = func(string) DownloadRoute {
		return DownloadRoute{ProxyDial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, proxyServer.Listener.Addr().String())
		}}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if _, err := download(ctx, options, t.TempDir()); err != nil {
		t.Fatalf("代理响应体超时后未在同一截止时间内完成直连：%v", err)
	}
	if proxyRequests.Load() != 1 || directRequests.Load() != 1 {
		t.Fatal("代理超时后未进行一次直连回退")
	}
}
