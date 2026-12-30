package coreadapter

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"sync"
	"time"
)

type serviceTarget struct{ name, address string }
type ServiceResult struct {
	Name       string `json:"name"`
	Status     string `json:"status"`
	Delay      *int64 `json:"delay,omitempty"`
	StatusCode int    `json:"statusCode,omitempty"`
	Message    string `json:"message,omitempty"`
}

var diagnosticTargets = []serviceTarget{{"Google", "https://www.google.com/generate_204"}, {"GitHub", "https://github.com/"}, {"YouTube", "https://www.youtube.com/generate_204"}}

func (e *Engine) diagnostics() (any, error) {
	e.mu.Lock()
	if e.dataDir == "" {
		e.mu.Unlock()
		return nil, failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	state, port, generation, lastError := e.state, e.port, e.generation, e.lastError
	if port == 0 && e.current != nil {
		port = e.current.General.Port
	}
	e.mu.Unlock()
	results := make([]ServiceResult, len(diagnosticTargets))
	if state != "running" || port == 0 {
		for i, target := range diagnosticTargets {
			message := "内核未连接"
			status := "not_connected"
			if state == "running" {
				message = "Mixed 与 HTTP 监听均已禁用，未进行本地 HTTP 代理检测"
				status = "error"
			}
			results[i] = ServiceResult{Name: target.name, Status: status, Message: message}
		}
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		results = probeServices(ctx, port, diagnosticTargets)
		cancel()
	}
	e.mu.Lock()
	if e.generation != generation || e.state != state {
		state = e.state
		generation = e.generation
		for i := range results {
			results[i].Status = "not_connected"
			results[i].Delay = nil
			results[i].Message = "内核运行状态已改变，请重新检测"
		}
	}
	e.mu.Unlock()
	e.logMu.Lock()
	logFileError := e.logFileError
	e.logMu.Unlock()
	return map[string]any{"platform": runtime.GOOS, "arch": runtime.GOARCH, "go": runtime.Version(), "coreVersion": CoreVersion, "coreCommit": CoreCommit, "state": state, "generation": generation, "port": port, "tun": tunActive(), "lastError": lastError, "services": results, "logFileError": logFileError}, nil
}

func probeServices(ctx context.Context, port int, targets []serviceTarget) []ServiceResult {
	results := make([]ServiceResult, len(targets))
	// 显式指定本核心代理，不读取 HTTP_PROXY 或系统代理，避免检测到其他代理的结果。
	proxy := &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", fmt.Sprint(port))}
	transport := &http.Transport{Proxy: http.ProxyURL(proxy), DialContext: (&net.Dialer{Timeout: 3 * time.Second}).DialContext, TLSHandshakeTimeout: 3 * time.Second, ResponseHeaderTimeout: 4 * time.Second, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var group sync.WaitGroup
	slots := make(chan struct{}, 3)
	for i, target := range targets {
		group.Add(1)
		go func() {
			defer group.Done()
			result := ServiceResult{Name: target.name, Status: "error"}
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-ctx.Done():
				result.Message = "检测超时"
				results[i] = result
				return
			}
			start := time.Now()
			request, err := http.NewRequestWithContext(ctx, http.MethodHead, target.address, nil)
			if err == nil {
				request.Header.Set("User-Agent", "nodex-connectivity/1")
				var response *http.Response
				response, err = client.Do(request)
				if err == nil {
					response.Body.Close()
					result.StatusCode = response.StatusCode
					if response.StatusCode >= 200 && response.StatusCode < 400 {
						elapsed := time.Since(start).Milliseconds()
						result.Status = "ok"
						result.Delay = &elapsed
					} else {
						result.Message = fmt.Sprintf("HTTP %d", response.StatusCode)
					}
				}
			}
			if err != nil {
				if ctx.Err() != nil {
					result.Message = "检测超时"
				} else {
					result.Message = "本核心代理无法访问该站点"
				}
			}
			results[i] = result
		}()
	}
	group.Wait()
	return results
}
