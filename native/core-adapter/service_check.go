package coreadapter

// 服务检测代码遵循 GPLv3，上游版本和修改记录见 SOURCES.md。
// 此处仅创建辅助连接，不调用 selector、URLTest 或生命周期接口。
import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	mhttp "github.com/metacubex/http"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
)

const (
	serviceCheckConcurrency  = 4
	serviceSweepBudgetFactor = 6
	serviceHtmlMaxBody       = 512 * 1024
	serviceSmallMaxBody      = 16 * 1024
	serviceScanMaxBody       = 8 * 1024 * 1024
	serviceAvailable         = "available"
	serviceUnavailable       = "unavailable"
	serviceRestricted        = "restricted"
	serviceDisallowedIsp     = "disallowed-isp"
	serviceBlocked           = "blocked"
	serviceUnsupportedRegion = "unsupported-region"
	serviceOriginalsOnly     = "originals-only"
	serviceComingSoon        = "coming-soon"
	serviceTimeout           = "timeout"
	serviceFailed            = "failed"
	serviceBrowserUserAgent  = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

type ServiceCheckItem struct {
	Name        string   `json:"name"`
	Status      string   `json:"status"`
	Delay       int64    `json:"delay,omitempty"`
	Region      string   `json:"region,omitempty"`
	Chains      []string `json:"chains,omitempty"`
	CheckedAt   string   `json:"checkedAt"`
	IP          string   `json:"ip,omitempty"`
	CountryCode string   `json:"countryCode,omitempty"`
	Message     string   `json:"message,omitempty"`
}

type ServiceChecks struct {
	Generation uint64             `json:"generation"`
	RouteKey   string             `json:"routeKey"`
	Items      []ServiceCheckItem `json:"items"`
	RequestID  string             `json:"requestId,omitempty"`
	Running    bool               `json:"running,omitempty"`
}

type serviceChecker struct {
	name  string
	check func(serviceEnv) ServiceCheckItem
}

var serviceCheckers = []serviceChecker{
	{"google", checkReachable("https://www.google.com/generate_204")},
	{"github", checkReachable("https://github.com/")},
	{"youtube", checkYouTubePremium}, {"chatgpt", checkChatGpt},
	{"claude", checkClaude}, {"gemini", checkGemini}, {"netflix", checkNetflix},
	{"disney-plus", checkDisneyPlus}, {"prime-video", checkPrimeVideo},
	{"spotify", checkSpotify}, {"tiktok", checkTikTok}, {"discord", checkDiscord}, {"bilibili", checkBilibili},
}

type serviceClaimKey struct {
	owner *Engine
	name  string
}

var serviceClaims = struct {
	sync.Mutex
	active map[serviceClaimKey]*context.CancelFunc
}{active: map[serviceClaimKey]*context.CancelFunc{}}
var serviceCheckSlots = make(chan struct{}, serviceCheckConcurrency)

// 注入点仅用于包内回环测试，不作为 RPC 参数，也不修改固定公网检测目标。
type serviceTestOptions struct {
	checkers       []serviceChecker
	sender         func(context.Context, serviceProbeRequest) *ProbeResult
	egressEndpoint string
	progress       func(ServiceCheckItem)
	sweep          *serviceSweep
}

func (e *Engine) services(payload string) (any, error) {
	return e.serviceRequest(payload, serviceTestOptions{})
}

// 立即返回句柄，让串行原生桥也可读取当前批次。每个 Engine 仅保存最近一次检测，
// 有界快照至多包含全部 13 个服务；旧任务不能向新批次写入结果。
type serviceSweep struct {
	mu     sync.Mutex
	result ServiceChecks
	err    error
}

func (e *Engine) serviceRequest(payload string, testing serviceTestOptions) (any, error) {
	var opt struct {
		RequestID string   `json:"requestId"`
		Names     []string `json:"names"`
	}
	if err := decodePayload(payload, &opt); err != nil {
		return nil, err
	}
	if opt.RequestID == "" {
		return e.servicesWith(payload, testing)
	}
	if !validDiagnosisID.MatchString(opt.RequestID) {
		return nil, failure("INVALID_REQUEST", "服务检测请求标识无效", false)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state != "running" {
		return nil, failure("NOT_RUNNING", "请先连接后检测服务状态", false)
	}
	if len(opt.Names) == 0 {
		run := e.serviceSweep
		if run == nil {
			return nil, failure("STALE_OPERATION", "服务检测已过期", true)
		}
		run.mu.Lock()
		defer run.mu.Unlock()
		if run.result.RequestID != opt.RequestID || run.result.Generation != e.generation || run.result.RouteKey != e.serviceRouteKeyLocked() {
			return nil, failure("STALE_OPERATION", "服务检测路由已变化", true)
		}
		snapshot := run.result
		snapshot.Items = append([]ServiceCheckItem{}, run.result.Items...)
		return snapshot, run.err
	}
	initial := ServiceChecks{Generation: e.generation, RouteKey: e.serviceRouteKeyLocked(), RequestID: opt.RequestID, Running: true, Items: []ServiceCheckItem{}}
	run := &serviceSweep{result: initial}
	e.serviceSweep = run
	testing.sweep = run
	testing.progress = func(item ServiceCheckItem) {
		run.mu.Lock()
		defer run.mu.Unlock()
		for i, prev := range run.result.Items {
			if prev.Name == item.Name {
				run.result.Items[i] = item
				return
			}
		}
		run.result.Items = append(run.result.Items, item)
	}
	go func() {
		var value any
		var err error
		defer func() {
			run.mu.Lock()
			defer run.mu.Unlock()
			run.result.Running = false
			if recover() != nil {
				err = failure("CORE_PANIC", "服务检测异常终止", true)
			}
			if err == nil {
				final := value.(ServiceChecks)
				if final.Generation != initial.Generation || final.RouteKey != initial.RouteKey {
					err = failure("STALE_OPERATION", "服务检测路由已变化", true)
				} else {
					run.result.Items = final.Items
				}
			}
			run.err = err
		}()
		value, err = e.servicesWith(payload, testing)
	}()
	return initial, nil
}

func (e *Engine) serviceRouteKeyLocked() string {
	// provider 可以原地发布同名、同地址的新实例；仅比较 selector 名字会
	// 错把旧连接结果配上新实例的出口。实例身份只进入内存哈希，不暴露配置。
	instances := map[string]string{}
	for name, proxy := range allProxies() {
		instances[name] = fmt.Sprintf("%p", proxy)
	}
	identity, _ := json.Marshal(instances)
	return fmt.Sprintf("%x", sha256.Sum256(append([]byte(e.egressKeyLocked("")), identity...)))
}

func (e *Engine) servicesWith(payload string, testing serviceTestOptions) (any, error) {
	var options struct {
		Names   []string `json:"names"`
		Timeout int64    `json:"timeout"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	checkers := testing.checkers
	if checkers == nil {
		checkers = serviceCheckers
	}
	wanted, err := selectedServiceCheckers(options.Names, checkers)
	if err != nil {
		return nil, err
	}
	timeout := 10 * time.Second
	if options.Timeout > 0 {
		timeout = time.Duration(min(options.Timeout, 30000)) * time.Millisecond
	}
	e.mu.Lock()
	if e.dataDir == "" || e.state != "running" {
		e.mu.Unlock()
		return nil, failure("NOT_RUNNING", "请先连接后检测服务状态", false)
	}
	generation, routeKey := e.generation, e.serviceRouteKeyLocked()
	if testing.sweep != nil && (testing.sweep != e.serviceSweep || testing.sweep.result.Generation != generation || testing.sweep.result.RouteKey != routeKey) {
		e.mu.Unlock()
		return nil, failure("STALE_OPERATION", "服务检测已过期", true)
	}
	// IPC 与宿主的总预算固定封顶一分钟，单请求调整不能无限放大整批等待。
	ctx, cancel := context.WithTimeout(context.Background(), min(timeout*serviceSweepBudgetFactor, 60*time.Second))
	defer cancel()
	items := make([]ServiceCheckItem, len(wanted))
	contexts, release := claimServices(e, ctx, wanted, cancel)
	e.mu.Unlock()
	defer release()
	current := func() bool {
		e.mu.Lock()
		defer e.mu.Unlock()
		return e.state == "running" && e.generation == generation && e.serviceRouteKeyLocked() == routeKey
	}
	var group sync.WaitGroup
	exits := serviceExitLookups{slots: make(chan struct{}, serviceCheckConcurrency), endpoint: testing.egressEndpoint}
	for i, checker := range wanted {
		group.Add(1)
		go func(index int, checker serviceChecker) {
			defer group.Done()
			select {
			case serviceCheckSlots <- struct{}{}:
				env := serviceEnv{ctx: contexts[index], timeout: timeout, sender: testing.sender, current: current}
				items[index] = runServiceCheck(env, checker)
				<-serviceCheckSlots
			case <-contexts[index].Done():
				items[index] = ServiceCheckItem{Name: checker.name, Status: serviceTimeout, CheckedAt: time.Now().UTC().Format(time.RFC3339Nano)}
			}
			if testing.progress != nil {
				testing.progress(items[index])
			}
			if len(items[index].Chains) != 0 && current() && ctx.Err() == nil {
				address := exits.lookup(ctx, items[index].Chains[0])
				if address.Status == "ok" {
					items[index].IP, items[index].CountryCode = address.IP, address.CountryCode
					if testing.progress != nil {
						testing.progress(items[index])
					}
				}
			}
		}(i, checker)
	}
	group.Wait()
	if !current() {
		return nil, failure("STALE_OPERATION", "服务检测期间配置或节点选择发生变化，已丢弃旧结果", true)
	}
	for _, serviceCtx := range contexts {
		if errors.Is(serviceCtx.Err(), context.Canceled) {
			return nil, failure("STALE_OPERATION", "服务已重新检测，已丢弃旧结果", true)
		}
	}
	return ServiceChecks{Generation: generation, RouteKey: routeKey, Items: items}, nil
}

func selectedServiceCheckers(names []string, all []serviceChecker) ([]serviceChecker, error) {
	if len(names) == 0 {
		return all, nil
	}
	result := make([]serviceChecker, 0, len(names))
	seen := map[string]bool{}
	for _, name := range names {
		if seen[name] {
			continue
		}
		found := false
		for _, checker := range all {
			if checker.name == name {
				result = append(result, checker)
				found = true
				break
			}
		}
		if !found {
			return nil, failure("INVALID_SERVICE", "未知的服务检测目标："+name, false)
		}
		seen[name] = true
	}
	return result, nil
}

func claimServices(owner *Engine, parent context.Context, checkers []serviceChecker, cancelBatch context.CancelFunc) ([]context.Context, func()) {
	contexts := make([]context.Context, len(checkers))
	releases := make([]func(), 0, len(checkers))
	for i, checker := range checkers {
		key := serviceClaimKey{owner, checker.name}
		ctx, cancel := context.WithCancel(parent)
		// 同一服务的旧结果已不可再提交，取消其整批辅助请求（包括正在进行
		// 的出口查询）。key 包含 Engine 身份，不影响其他核心或新批次。
		var abort context.CancelFunc = func() { cancel(); cancelBatch() }
		claim := &abort
		serviceClaims.Lock()
		if old := serviceClaims.active[key]; old != nil {
			(*old)()
		}
		serviceClaims.active[key] = claim
		serviceClaims.Unlock()
		contexts[i] = ctx
		releases = append(releases, func() {
			cancel()
			serviceClaims.Lock()
			defer serviceClaims.Unlock()
			if serviceClaims.active[key] == claim {
				delete(serviceClaims.active, key)
			}
		})
	}
	return contexts, func() {
		for _, release := range releases {
			release()
		}
	}
}

func runServiceCheck(env serviceEnv, checker serviceChecker) (item ServiceCheckItem) {
	item = ServiceCheckItem{Status: serviceFailed}
	defer func() {
		if recover() != nil {
			item = ServiceCheckItem{Status: serviceFailed}
		}
		item.Name, item.CheckedAt = checker.name, time.Now().UTC().Format(time.RFC3339Nano)
	}()
	item = checker.check(env)
	if item.Status == serviceTimeout {
		deadline, exists := env.ctx.Deadline()
		if !exists || time.Until(deadline) >= env.timeout {
			item = checker.check(env)
		}
	}
	return item
}

type serviceEnv struct {
	ctx     context.Context
	timeout time.Duration
	sender  func(context.Context, serviceProbeRequest) *ProbeResult
	current func() bool
}

type serviceProbeRequest struct {
	method, url string
	headers     map[string]string
	body        []byte
	maxBody     int64
	noRedirect  bool
	until       func(string) bool
}

type ProbeResult struct {
	StatusCode     int
	Delay          int64
	Body, Url      string
	Chains         []string
	Error, Message string
	header         mhttp.Header
	lowerBody      string
}

func (e serviceEnv) get(address string, maxBody int64) *ProbeResult {
	return e.send(serviceProbeRequest{method: mhttp.MethodGet, url: address, maxBody: maxBody})
}
func (e serviceEnv) scan(address string, until func(string) bool) *ProbeResult {
	return e.send(serviceProbeRequest{method: mhttp.MethodGet, url: address, maxBody: serviceScanMaxBody, until: until})
}
func (e serviceEnv) send(req serviceProbeRequest) *ProbeResult {
	if e.current != nil && !e.current() {
		return &ProbeResult{Error: serviceFailed}
	}
	ctx, cancel := context.WithTimeout(e.ctx, e.timeout)
	defer cancel()
	if e.sender != nil {
		return e.sender(ctx, req)
	}
	return runServiceProbe(ctx, req)
}

// 每次新连接都让 Mihomo 按目的地址与当前 mode/rules 选路。直接使用返回的
// 协议实例拨号，不走 HandleTCPConn 的业务统计，也不调用节点健康测速。
func runServiceProbe(ctx context.Context, req serviceProbeRequest) *ProbeResult {
	result := &ProbeResult{Url: req.url}
	var routeMu sync.Mutex
	var chains []string
	// Transport 可能在请求取消后才结束候选拨号；只修改局部路由记录。
	// 仅在收到最终 HTTP 响应后提交快照，避免重定向最终失败时把前一跳
	// 的节点和出口误显示为该服务的结果。
	fail := func(err error) *ProbeResult {
		result.Error, result.Message = serviceFailed, redactLog(err.Error())
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || networkErrorKind(err) == "连接超时" {
			result.Error = serviceTimeout
		}
		return result
	}
	tlsConfig, err := ca.GetTLSConfig(ca.Option{})
	if err != nil {
		return fail(err)
	}
	transport := &mhttp.Transport{
		TLSClientConfig: tlsConfig, DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			metadata := &C.Metadata{NetWork: C.TCP, Type: C.INNER, DNSMode: C.DNSNormal, Process: C.MihomoName}
			if err := metadata.SetRemoteAddress(address); err != nil {
				return nil, err
			}
			conn, err := dialProbe(ctx, nil, metadata)
			if err == nil {
				routeMu.Lock()
				chains = append([]string(nil), conn.Chains()...)
				routeMu.Unlock()
			}
			return conn, err
		},
	}
	defer transport.CloseIdleConnections()
	client := &mhttp.Client{Transport: transport}
	if req.noRedirect {
		client.CheckRedirect = func(*mhttp.Request, []*mhttp.Request) error { return mhttp.ErrUseLastResponse }
	}
	method := req.method
	if method == "" {
		method = mhttp.MethodGet
	}
	request, err := mhttp.NewRequestWithContext(ctx, method, req.url, bytes.NewReader(req.body))
	if err != nil {
		return fail(err)
	}
	request.Header.Set("User-Agent", serviceBrowserUserAgent)
	for key, value := range req.headers {
		request.Header.Set(key, value)
	}
	start := time.Now()
	response, err := client.Do(request)
	if err != nil {
		return fail(err)
	}
	defer response.Body.Close()
	routeMu.Lock()
	result.Chains = append([]string(nil), chains...)
	routeMu.Unlock()
	result.Delay = max(1, time.Since(start).Milliseconds())
	result.StatusCode, result.header, result.Url = response.StatusCode, response.Header, response.Request.URL.String()
	if req.maxBody > 0 {
		result.Body = readServiceBody(response.Body, req.maxBody, req.until)
	}
	return result
}

func readServiceBody(body io.Reader, limit int64, until func(string) bool) string {
	limited := io.LimitReader(body, limit)
	if until == nil {
		data, _ := io.ReadAll(limited)
		return string(data)
	}
	var buffer bytes.Buffer
	chunk := make([]byte, 32*1024)
	for {
		n, err := limited.Read(chunk)
		if n > 0 {
			start := max(0, buffer.Len()-256)
			buffer.Write(chunk[:n])
			if until(string(buffer.Bytes()[start:])) {
				break
			}
		}
		if err != nil {
			break
		}
	}
	return buffer.String()
}

type serviceExitLookups struct {
	byNode   sync.Map
	slots    chan struct{}
	endpoint string
}

// 同一批次中相同实际出口仅探测一次。首个使用该节点的服务可立即补充地址，
// 其余服务复用在途或已完成的结果；不同出口独立进行。
func (s *serviceExitLookups) lookup(ctx context.Context, node string) (result EgressResult) {
	type pending struct {
		done   chan struct{}
		result EgressResult
	}
	entry := &pending{done: make(chan struct{})}
	old, exists := s.byNode.LoadOrStore(node, entry)
	if exists {
		other := old.(*pending)
		select {
		case <-other.done:
			return other.result
		case <-ctx.Done():
			return EgressResult{}
		}
	}
	defer func() {
		_ = recover() // 可选的出口元信息失败不影响已经确认的服务状态。
		entry.result = result
		close(entry.done)
	}()
	proxy := allProxies()[node]
	if proxy == nil {
		return EgressResult{}
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-ctx.Done():
		return EgressResult{}
	}
	requestCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	endpoint := s.endpoint
	if endpoint == "" {
		endpoint = "https://www.cloudflare.com/cdn-cgi/trace"
	}
	return lookupEgress(requestCtx, proxy, EgressResult{}, endpoint)
}

func checkReachable(address string) func(serviceEnv) ServiceCheckItem {
	return func(env serviceEnv) ServiceCheckItem {
		result := env.get(address, 0)
		item := itemFrom(result)
		if item.Status == "" {
			item.Status = statusFromCode(result.StatusCode)
		}
		return item
	}
}
func itemFrom(result *ProbeResult) ServiceCheckItem {
	if result == nil {
		return ServiceCheckItem{Status: serviceFailed}
	}
	item := ServiceCheckItem{Delay: result.Delay, Chains: result.Chains}
	if result.Error != "" {
		item.Status, item.Delay, item.Message = result.Error, 0, result.Message
	}
	return item
}
func statusFromCode(code int) string {
	switch {
	case code >= 200 && code < 300:
		return serviceAvailable
	case code == 401 || code == 403 || code == 429 || code == 451:
		return serviceRestricted
	default:
		return serviceUnavailable
	}
}
func answered(item ServiceCheckItem, result *ProbeResult) bool {
	return item.Status == "" && result != nil
}
func bodyContains(result *ProbeResult, needles ...string) bool {
	if result.lowerBody == "" {
		result.lowerBody = strings.ToLower(result.Body)
	}
	for _, needle := range needles {
		if strings.Contains(result.lowerBody, needle) {
			return true
		}
	}
	return false
}
func traceValue(body, key string) string {
	for _, line := range strings.Split(body, "\n") {
		if rest, found := strings.CutPrefix(line, key+"="); found {
			return strings.TrimSpace(rest)
		}
	}
	return ""
}
