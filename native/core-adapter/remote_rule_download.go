package coreadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"

	"github.com/metacubex/mihomo/common/utils"
	"github.com/metacubex/mihomo/config"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/listener/inner"
	"github.com/metacubex/mihomo/rules"
	ruleprovider "github.com/metacubex/mihomo/rules/provider"
	"go.yaml.in/yaml/v3"
	"golang.org/x/net/http/httpguts"
)

const (
	managedRuleProviderKey = "x-nodex-managed"
	managedRuleScopeKey    = "x-nodex-rule-scope"
	remoteRuleTimeout      = 24 * time.Second
)

type remoteRuleRequest struct {
	subscriptionDownloadOptions
	ProfileID string                     `json:"profileId"`
	Name      string                     `json:"name"`
	Behavior  string                     `json:"behavior"`
	Format    string                     `json:"format"`
	Interval  int                        `json:"interval"`
	Headers   map[string]json.RawMessage `json:"headers"`
	BuiltIn   bool                       `json:"builtIn"`
	Fallback  []string                   `json:"fallback"`
}

func validRemoteRuleScope(scope string) bool {
	return len(scope) <= 128 && !strings.ContainsFunc(scope, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
	})
}

func (request remoteRuleRequest) cachePath(headers http.Header) (string, error) {
	attrs := map[string]any{
		"type": "http", "url": request.URL, "behavior": request.Behavior, "format": request.Format,
		"interval": request.Interval, "size-limit": maxRemoteRuleBytes,
	}
	if request.ProfileID != "" && !request.BuiltIn {
		attrs[managedRuleScopeKey] = request.ProfileID
	}
	if len(headers) != 0 {
		attrs["header"] = map[string][]string(headers)
	}
	if err := normalizeProviderPaths(map[string]any{"rule-providers": map[string]any{request.Name: attrs}}, "rule-providers"); err != nil {
		return "", err
	}
	path := attrs["path"].(string)
	if request.BuiltIn {
		path = filepath.Join(filepath.Dir(path), "built-in", filepath.Base(path))
	}
	return path, nil
}

func remoteRuleDataDir(dataDir string) string {
	if (runtime.GOOS == "ios" || runtime.GOOS == "darwin") && filepath.Base(dataDir) == "Core-validation" {
		// 苹果宿主在断开时使用隔离内核，缓存由同一共享容器中的隧道内核读取。
		return filepath.Join(filepath.Dir(dataDir), "Core-tunnel")
	}
	return dataDir
}

func (e *Engine) remoteRuleStatus(payload string) (any, error) {
	var query struct {
		ProfileID string              `json:"profileId"`
		Providers []remoteRuleRequest `json:"providers"`
	}
	if err := decodePayload(payload, &query); err != nil {
		return nil, err
	}
	if !validRemoteRuleScope(query.ProfileID) || len(query.Providers) > 160 {
		return nil, failure("INVALID_REMOTE_RULE", "无效的远程规则集状态查询", false)
	}
	e.mu.Lock()
	dataDir := remoteRuleDataDir(e.dataDir)
	e.mu.Unlock()
	items := make([]Resource, 0, len(query.Providers))
	for _, item := range query.Providers {
		item.ProfileID = query.ProfileID
		if item.BuiltIn && !validBuiltInRuleRequest(item) {
			return nil, failure("INVALID_REMOTE_RULE", "内置规则集参数无效", false)
		}
		headers, err := remoteRuleHeaders(item.Headers)
		if err != nil {
			return nil, failure("INVALID_REMOTE_RULE", "无效的规则集请求头", false)
		}
		path, err := item.cachePath(headers)
		if err != nil {
			return nil, err
		}
		resource := Resource{ID: "rule:" + item.Name, Name: item.Name, Kind: "rule", VehicleType: "HTTP", CanUpdate: true}
		if dataDir != "" {
			resourceFileInfo(&resource, filepath.Join(dataDir, path))
			if item.BuiltIn {
				if live := e.activeBuiltInRules(item.Name, filepath.Join(dataDir, path)); live != nil {
					resource.Count = live.Count()
				} else if resource.UpdatedAt == "" {
					resource.Count = len(item.Fallback)
				}
			}
			if resource.UpdatedAt == "" && item.ProfileID != "" && !item.BuiltIn {
				item.ProfileID = ""
				if old, err := item.cachePath(headers); err == nil {
					resourceFileInfo(&resource, filepath.Join(dataDir, old))
				}
			}
		}
		items = append(items, resource)
	}
	return items, nil
}

func (e *Engine) prepareRemoteRule(payload string) (any, error) {
	var request remoteRuleRequest
	if err := decodePayload(payload, &request); err != nil {
		return nil, err
	}
	request.Name = strings.TrimSpace(request.Name)
	if !validRemoteRuleScope(request.ProfileID) || request.Name == "" || len([]rune(request.Name)) > 128 || strings.ContainsRune(request.Name, ',') || strings.ContainsFunc(request.Name, unicode.IsControl) ||
		request.Interval < 0 || request.Interval > 365*24*60*60 || len(request.UserAgent) > appLimits.MaxUserAgentLength ||
		!httpguts.ValidHeaderFieldValue(request.UserAgent) {
		return nil, failure("INVALID_REMOTE_RULE", "规则名称、更新间隔或 User-Agent 无效", false)
	}
	if request.BuiltIn && !validBuiltInRuleRequest(request) {
		return nil, failure("INVALID_REMOTE_RULE", "内置规则集参数无效", false)
	}
	if (request.Behavior == "") != (request.Format == "") {
		return nil, failure("INVALID_REMOTE_RULE", "请同时选择规则类型和格式，或使用自动识别", false)
	}
	if request.Behavior != "" {
		if _, err := P.ParseBehavior(request.Behavior); err != nil {
			return nil, failure("INVALID_REMOTE_RULE", "规则类型无效", false)
		}
		if _, err := P.ParseRuleFormat(request.Format); err != nil || request.Behavior == "classical" && request.Format == "mrs" {
			return nil, failure("INVALID_REMOTE_RULE", "规则格式无效，MRS 仅支持域名或 IP 网段", false)
		}
	}
	address, err := remoteRuleURL(request.URL)
	if err != nil {
		return nil, failure("INVALID_REMOTE_RULE", err.Error(), false)
	}
	headers, err := remoteRuleHeaders(request.Headers)
	if err != nil {
		return nil, failure("INVALID_REMOTE_RULE", err.Error(), false)
	}

	e.mu.Lock()
	dataDir, userAgent := e.dataDir, e.settings.SubscriptionUserAgent
	running := e.state == "running"
	exited := e.desktopExited
	e.mu.Unlock()
	if dataDir == "" || exited {
		return nil, failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	dataDir = remoteRuleDataDir(dataDir)
	if request.UserAgent == "" {
		request.UserAgent = userAgent
	}
	if request.BuiltIn {
		path, err := request.cachePath(headers)
		if err != nil {
			return nil, err
		}
		key := filepath.Join(dataDir, path)
		if _, loaded := builtInRuleDownloads.LoadOrStore(key, struct{}{}); loaded {
			return nil, failure("RESOURCE_UPDATE_BUSY", "该内置规则集正在更新", true)
		}
		defer builtInRuleDownloads.Delete(key)
	}
	// 使用后台短请求。下载、格式识别和写入缓存都不占有内核生命周期锁。
	content, err := downloadRemoteRule(context.Background(), address, headers, request.subscriptionDownloadOptions, request.Behavior, request.Format, running)
	if err != nil {
		var contentErr *remoteRuleContentError
		if errors.As(err, &contentErr) {
			return nil, failure("INVALID_REMOTE_RULE_CONTENT", contentErr.Error(), false)
		}
		return nil, failure("REMOTE_RULE_DOWNLOAD_FAILED", err.Error(), true)
	}
	request.Behavior, request.Format = content.behavior, content.format
	path, err := request.cachePath(headers)
	if err != nil {
		return nil, err
	}
	cachePath := filepath.Join(dataDir, path)
	count := 0
	if request.BuiltIn {
		next, err := parseBuiltInRuleProvider(request, content.data)
		if err != nil {
			return nil, failure("INVALID_REMOTE_RULE_CONTENT", err.Error(), false)
		}
		if err := writeRemoteRuleCache(cachePath, content.data); err != nil {
			return nil, failure("REMOTE_RULE_CACHE_FAILED", "下载完成，但无法保存本地规则缓存", true)
		}
		count = next.Count()
		e.publishBuiltInRules(request.Name, cachePath, next)
	} else if err := writeRemoteRuleCache(cachePath, content.data); err != nil {
		return nil, failure("REMOTE_RULE_CACHE_FAILED", "下载完成，但无法保存本地规则缓存", true)
	}
	return map[string]any{"behavior": content.behavior, "format": content.format, "size": len(content.data), "count": count}, nil
}

func remoteRuleURL(value string) (*url.URL, error) {
	parsed, err := url.Parse(value)
	if len(value) > 4096 || err != nil || parsed == nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" ||
		strings.Contains(value, `\`) || strings.ContainsFunc(value, unicode.IsControl) {
		return nil, errors.New("请填写有效的 HTTP 或 HTTPS 规则文件地址")
	}
	// GitHub 网页地址转换为该仓库自己的 raw 下载入口；保留原地址作为配置和缓存标识。
	if strings.EqualFold(parsed.Hostname(), "github.com") && (parsed.Port() == "" || parsed.Port() == "443") && parsed.Scheme == "https" {
		parts := strings.SplitN(strings.TrimPrefix(parsed.EscapedPath(), "/"), "/", 4)
		if len(parts) == 4 && parts[0] != "" && parts[1] != "" && parts[2] == "blob" && strings.Contains(parts[3], "/") {
			parts[2] = "raw"
			parsed.RawPath = "/" + strings.Join(parts, "/")
			parsed.Path, _ = url.PathUnescape(parsed.RawPath)
		}
	}
	parsed.Fragment = ""
	return parsed, nil
}

func remoteRuleHeaders(raw map[string]json.RawMessage) (http.Header, error) {
	result := http.Header{}
	if len(raw) > 32 {
		return nil, errors.New("远程规则最多设置 32 个请求头")
	}
	totalSize := 0
	for key, encoded := range raw {
		var values []string
		var scalar string
		if len(encoded) > 0 && encoded[0] == '"' && json.Unmarshal(encoded, &scalar) == nil {
			values = []string{scalar}
		} else if err := json.Unmarshal(encoded, &values); err != nil {
			return nil, errors.New("远程规则请求头需要文本内容")
		}
		name := strings.ToLower(key)
		if len(name) > 128 || !httpguts.ValidHeaderFieldName(name) || len(values) == 0 || len(values) > 16 || result[name] != nil {
			return nil, errors.New("远程规则请求头名称、数量或内容无效")
		}
		switch name {
		case "host", "proxy-authorization", "content-length", "transfer-encoding", "upgrade", "connection":
			return nil, errors.New("远程规则请求头包含专用于传输层的字段")
		}
		totalSize += len(name)
		for _, value := range values {
			if !httpguts.ValidHeaderFieldValue(value) {
				return nil, errors.New("远程规则请求头包含无效字符")
			}
			totalSize += len(value)
		}
		if totalSize > 16*1024 {
			return nil, errors.New("远程规则请求头过长")
		}
		result[name] = values
	}
	return result, nil
}

type remoteRuleContentError struct{ error }

func downloadRemoteRule(ctx context.Context, address *url.URL, headers http.Header, options subscriptionDownloadOptions, behavior, format string, runtimeAvailable bool) (remoteRuleContent, error) {
	ctx, cancel := context.WithTimeout(ctx, remoteRuleTimeout)
	defer cancel()
	direct := func(ctx context.Context, network, target string) (net.Conn, error) {
		return subscriptionDirectDial(ctx, network, target, options)
	}
	if runtime.GOOS == "android" && options.PhysicalNetwork == 0 {
		// 定时更新没有宿主的旧物理网络编号，交给仍在运行的核心处理当前网络路由。
		direct = nil
	}
	var causes []error
	run := func(label string, timeout time.Duration, dial subscriptionDial, proxy func(*http.Request) (*url.URL, error)) remoteRuleContent {
		attempt, stop := context.WithTimeout(ctx, timeout)
		defer stop()
		data, err := fetchRemoteRule(attempt, address, headers, options.UserAgent, dial, proxy)
		if err == nil {
			content, contentErr := normalizeRemoteRuleContent(data, behavior, format)
			if contentErr == nil {
				return content
			}
			err = &remoteRuleContentError{contentErr}
		}
		causes = append(causes, fmt.Errorf("%s：%w", label, err))
		return remoteRuleContent{}
	}
	if direct != nil {
		if content := run("直连", 7*time.Second, direct, nil); content.data != nil {
			return content, nil
		}
		proxy := func(req *http.Request) (*url.URL, error) {
			configured, _ := subscriptionSystemProxy(req.Context(), req.URL, options)
			if configured == nil {
				configured, _ = http.ProxyFromEnvironment(req)
			}
			if configured == nil {
				return nil, errRemoteRuleProxyUnavailable
			}
			return configured, nil
		}
		if content := run("系统代理", 8*time.Second, direct, proxy); content.data != nil {
			return content, nil
		}
	}
	if t := inner.GetTunnel(); runtimeAvailable && t != nil {
		if content := run("当前连接", 9*time.Second, func(_ context.Context, _, target string) (net.Conn, error) {
			return inner.HandleTcp(t, target, "")
		}, nil); content.data != nil {
			return content, nil
		}
	}
	if len(causes) == 0 {
		return remoteRuleContent{}, errors.New("暂无可用于下载规则的网络")
	}
	return remoteRuleContent{}, errors.Join(causes...)
}

var errRemoteRuleProxyUnavailable = errors.New("系统没有配置适用的代理")

func fetchRemoteRule(ctx context.Context, address *url.URL, headers http.Header, userAgent string, dial subscriptionDial, proxy func(*http.Request) (*url.URL, error)) ([]byte, error) {
	transport := &http.Transport{
		Proxy: proxy, DisableKeepAlives: true, ForceAttemptHTTP2: true,
		DialContext: func(_ context.Context, network, target string) (net.Conn, error) { return dial(ctx, network, target) },
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 5 || !validSubscriptionURL(req.URL) || via[len(via)-1].URL.Scheme == "https" && req.URL.Scheme != "https" {
			return errRemoteRuleRedirect
		}
		if req.URL.Scheme != address.Scheme || !strings.EqualFold(req.URL.Host, address.Host) {
			// 凭据可能使用任意自定义请求头，不只 Authorization；跨来源一律不转发用户填写的字段。
			for name := range headers {
				req.Header.Del(name)
			}
			req.Header.Del("Authorization")
		}
		req.Header.Del("Referer")
		return nil
	}}
	// 兼容 Stash 的 URL Basic Auth。请求地址、系统代理查找和错误信息均不包含凭据。
	requestAddress := *address
	requestAddress.User = nil
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestAddress.String(), nil)
	if err != nil {
		return nil, errors.New("远程规则下载地址无效")
	}
	for name, values := range headers {
		for _, value := range values {
			req.Header.Add(name, value)
		}
	}
	if address.User != nil && req.Header.Get("Authorization") == "" {
		password, _ := address.User.Password()
		req.SetBasicAuth(address.User.Username(), password)
	}
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", userAgent)
	}
	if req.Header.Get("Accept") == "" {
		req.Header.Set("Accept", "application/yaml,text/yaml,text/plain,application/octet-stream,*/*;q=0.5")
	}
	response, err := client.Do(req)
	if err != nil {
		// 不返回 net/http 原始错误，它可能含有完整规则 URL 或认证参数。
		if errors.Is(err, errRemoteRuleRedirect) {
			return nil, errRemoteRuleRedirect
		}
		if errors.Is(err, errRemoteRuleProxyUnavailable) {
			return nil, errRemoteRuleProxyUnavailable
		}
		return nil, errors.New(networkErrorKind(err))
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("服务器返回 HTTP %d", response.StatusCode)
	}
	if strings.Contains(strings.ToLower(response.Header.Get("Content-Type")), "text/html") {
		return nil, errors.New("服务器返回的是网页，请使用规则文件的原始下载地址")
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxRemoteRuleBytes+1))
	if err != nil {
		return nil, errors.New(networkErrorKind(err))
	}
	if len(data) == 0 || len(data) > maxRemoteRuleBytes {
		return nil, errors.New("下载的规则集为空或超过 16 MiB")
	}
	return data, nil
}

var errRemoteRuleRedirect = errors.New("规则文件重定向不安全或跳转次数过多")

func writeRemoteRuleCache(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".rule-update-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

type managedRemoteRuleVehicle struct {
	P.Vehicle
	headers   http.Header
	behavior  string
	format    string
	userAgent string
}

func (v managedRemoteRuleVehicle) Read(ctx context.Context, _ utils.HashType) ([]byte, utils.HashType, error) {
	address, err := remoteRuleURL(v.Url())
	if err != nil {
		return nil, utils.HashType{}, err
	}
	content, err := downloadRemoteRule(ctx, address, v.headers, subscriptionDownloadOptions{UserAgent: v.userAgent}, v.behavior, v.format, true)
	if err != nil {
		return nil, utils.HashType{}, err
	}
	return content.data, utils.MakeHash(content.data), nil
}

func (v managedRemoteRuleVehicle) Write(data []byte) error {
	return writeRemoteRuleCache(v.Path(), data)
}

// 使用内核原有规则策略和定时更新机制，仅替换 Nodex 管理规则的 HTTP 传输和内容检查。
func installManagedRemoteRuleVehicles(data []byte, cfg *config.Config, dataDir string) error {
	if !bytes.Contains(data, []byte(managedRuleProviderKey)) && !bytes.Contains(data, []byte(builtInRuleSourceKey)) {
		return nil
	}
	var source struct {
		Rules map[string]yaml.Node `yaml:"rule-providers"`
	}
	if err := yaml.Unmarshal(data, &source); err != nil {
		return err
	}
	for name, node := range source.Rules {
		var definition struct {
			Managed bool   `yaml:"x-nodex-managed"`
			Scope   string `yaml:"x-nodex-rule-scope"`
			Type    string `yaml:"type"`
			BuiltIn string `yaml:"x-nodex-builtin-source"`
		}
		if err := node.Decode(&definition); err != nil {
			return err
		}
		if definition.BuiltIn != "" && definition.Type == "inline" {
			if err := installBuiltInRuleProvider(cfg, dataDir, name, definition.BuiltIn, &node); err != nil {
				return err
			}
			continue
		}
		if !definition.Managed || definition.Type != "http" {
			continue
		}
		p, ok := cfg.RuleProviders[name].(*ruleprovider.RuleSetProvider)
		if !ok {
			continue
		}
		var options struct {
			Format   string              `yaml:"format"`
			Interval uint                `yaml:"interval"`
			Headers  map[string][]string `yaml:"header"`
		}
		if err := node.Decode(&options); err != nil {
			return err
		}
		format, err := P.ParseRuleFormat(options.Format)
		if err != nil {
			return err
		}
		if options.Format == "" {
			options.Format = "yaml"
		}
		vehicle := managedRemoteRuleVehicle{
			Vehicle: p.Vehicle(), headers: options.Headers, behavior: strings.ToLower(p.Behavior().String()),
			format: options.Format, userAgent: cfg.General.GlobalUA,
		}
		if definition.Scope != "" {
			// 升级时可沿用旧版相同来源的缓存。硬链接创建失败不会覆盖已下载的独立缓存。
			var legacy map[string]any
			if err := node.Decode(&legacy); err != nil {
				return err
			}
			delete(legacy, managedRuleScopeKey)
			if err := normalizeProviderPaths(map[string]any{"rule-providers": map[string]any{name: legacy}}, "rule-providers"); err != nil {
				return err
			}
			relative := legacy["path"].(string)
			previous := filepath.Join(filepath.Dir(vehicle.Path()), filepath.Base(relative))
			if info, err := os.Stat(previous); err == nil && info.Mode().IsRegular() {
				_ = os.Link(previous, vehicle.Path())
			}
		}
		cfg.RuleProviders[name] = ruleprovider.NewRuleSetProvider(name, p.Behavior(), format, time.Duration(options.Interval)*time.Second, vehicle, nil, nil, rules.ParseRule)
		_ = p.Close()
	}
	return nil
}
