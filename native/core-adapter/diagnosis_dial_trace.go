package coreadapter

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http/httptrace"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
)

// 仅诊断连接继承此上下文。Go net.Dialer 会在每个真实 socket 上调用
// ConnectStart/Done；普通业务和另外发起的双栈候选查询都不安装此观察器。
type diagnosisDialTraceKey struct{}

type socketAttempt struct {
	network         string
	address         netip.AddrPort
	start           time.Time
	end             time.Time
	success         bool
	ambiguous       bool
	canceled        bool
	timedOut        bool
	failure         string
	protocolFailure string
}

type diagnosisDialTrace struct {
	mu            sync.Mutex
	now           func() time.Time
	host          string
	port          uint16
	scope         *dnsResolverScope
	allowed       map[netip.Addr]bool
	resolved      map[netip.Addr]struct{}
	attempts      []socketAttempt
	unattributed  []socketAttempt
	dns           DiagnosisStep
	connect       DiagnosisStep
	report        func(DiagnosisStep)
	closed        bool
	skipped       int
	confirmedPeer netip.AddrPort
	raceResponse  netip.AddrPort
}

func startDiagnosisDialTrace(ctx context.Context, host, port string, scope *dnsResolverScope, report func(DiagnosisStep), planned ...netip.Addr) (context.Context, *diagnosisDialTrace) {
	n, _ := strconv.ParseUint(port, 10, 16)
	t := &diagnosisDialTrace{
		now:  newDiagnosisClock(),
		host: entryDomainKey(host), port: uint16(n), scope: scope, allowed: make(map[netip.Addr]bool), resolved: make(map[netip.Addr]struct{}), report: report,
		dns: DiagnosisStep{ID: "entry_dns"}, connect: DiagnosisStep{ID: "entry_connect"},
	}
	if len(planned) > 0 {
		// 第一阶段的地址只用于识别连接事件，不计入拨号阶段的 DNS 结果。
		for _, ip := range planned {
			t.allowed[ip.Unmap()] = true
		}
	} else if ip, err := netip.ParseAddr(host); err == nil {
		t.allowed[ip.Unmap()] = true
	} else if owner := dnsRecorderOwner.Load(); owner != nil && scope != nil && host != "" {
		// hosts 查询可能绕过解析器接口。已生效的 hosts 表只用于筛选
		// socket；读到 hosts 条目并不等价于观测到一次 DNS 查询。
		hosts := []string{}
		owner.mu.Lock()
		if owner.dnsScope.Load() == scope {
			if h, found := resolver.NodexDNS().DefaultHosts.Search(host, false); found {
				for _, ip := range h.IPs {
					t.allowed[ip.Unmap()] = true
					if !entryMapped(ip, scope.hostMapper()) {
						hosts = append(hosts, ip.Unmap().String())
					}
				}
			}
		}
		owner.mu.Unlock()
		if len(t.allowed) > 0 && report != nil {
			// 此时已查到配置表，先显示来源。是否实际连中某个候选，等待 socket 回调确认。
			report(DiagnosisStep{ID: "entry_dns", Source: "hosts", Status: "ok", Message: "已匹配本地 Hosts 的入口配置",
				Resolution: &EntryResolution{Source: "hosts", Addresses: hosts}, EntryAddressUnavailable: len(hosts) == 0})
		}
	}
	ctx = context.WithValue(ctx, diagnosisDialTraceKey{}, t)
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{ConnectStart: t.beginSocket, ConnectDone: t.endSocket}), t
}

// 连接事件按调用、配置代次、入口域名和解析器角色匹配，
// 避免混入同域名并发解析的候选、错误或耗时。
func beginDialLookup(ctx context.Context, r *observedResolver, host, family string) *diagnosisDialTrace {
	t, _ := ctx.Value(diagnosisDialTraceKey{}).(*diagnosisDialTrace)
	if t == nil || r.initiator != dnsInitiatorProxy {
		return nil
	}
	t.mu.Lock()
	sameScope := !t.closed && t.scope == r.scope
	t.mu.Unlock()
	if !sameScope {
		return nil
	}
	return t.lookup(host, family, "Mihomo 节点解析器")
}

func (t *diagnosisDialTrace) lookup(host, family, source string) *diagnosisDialTrace {
	if t == nil || t.host != entryDomainKey(host) {
		return nil
	}
	// 部分官方适配器也将 IP 字面量交给 resolver。它会直接采用该地址，
	// 此时没有发出 A/AAAA 查询；socket 事件仍按配置中的真实地址记录。
	if ip, err := netip.ParseAddr(host); err == nil && ip.IsValid() {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.closed {
		t.event(&t.dns, time.Now(), "running", source+"查询 "+family+"（"+host+"）", "", nil)
	}
	return t
}

func (t *diagnosisDialTrace) endLookup(start time.Time, family string, ips []netip.Addr, err error) {
	if t == nil {
		return
	}
	now := time.Now()
	ms := now.Sub(start).Milliseconds()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	var visible []string
	var mapped bool
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.IsValid() {
			continue
		}
		t.allowed[ip] = true
		t.resolved[ip] = struct{}{}
		if entryMapped(ip, t.scope.hostMapper()) {
			mapped = true
			continue
		}
		visible = append(visible, ip.String())
		if !slices.Contains(t.dns.Addresses, ip.String()) {
			t.dns.Addresses = append(t.dns.Addresses, ip.String())
		}
	}
	t.dns.DelayMS = &ms
	t.dns.Source = "resolver"
	status, message := "ok", family+" 返回："+strings.Join(visible, "、")
	switch {
	case err != nil:
		status, message = "error", family+" 查询失败："+visibleEntryText(redactLog(err.Error()), t.scope.hostMapper())
	case len(visible) == 0 && mapped:
		status, message = "info", family+" 应答没有可展示的真实入口地址"
	case len(visible) == 0:
		status, message = "info", family+" 未返回地址"
	}
	t.dns.EntryAddressUnavailable = len(t.dns.Addresses) == 0 && mapped
	slices.Sort(t.dns.Addresses)
	t.event(&t.dns, now, status, message, "", &ms)
}

// 供补充 DNS 查询对照原始 RR 集。已知 Hosts、IP 字面量和其他同域名请求
// 均不算本次实际解析结果；映射地址仅在内部参与比较，展示时仍统一过滤。
func (t *diagnosisDialTrace) observedDNSAnswers() []string {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	var answers []string
	for ip := range t.resolved {
		answers = append(answers, ip.String())
	}
	slices.Sort(answers)
	return answers
}

func (t *diagnosisDialTrace) event(step *DiagnosisStep, at time.Time, status, message, address string, ms *int64) {
	// 一个报告只携带新增事件。超过记录上限时继续让 Mihomo 正常拨号。
	if len(step.Events) >= 256 {
		return
	}
	e := DiagnosisEvent{At: at.UTC().Format(time.RFC3339Nano), Status: status, Message: message, Address: address, DelayMS: ms}
	step.Events = append(step.Events, e)
	step.Status, step.Message = status, message
	if status == "info" {
		step.Status = "not_observable"
	}
	if t.report != nil {
		update := DiagnosisStep{ID: step.ID, Status: step.Status, Message: message, Addresses: slices.Clone(step.Addresses), DelayMS: ms, Events: []DiagnosisEvent{e}}
		if step == &t.connect {
			update.ConnectionAttempts = t.connectionAttempts(t.confirmedPeer, false)
		}
		t.report(update)
	}
}

func (t *diagnosisDialTrace) visibleAddress(addr netip.AddrPort) string {
	if entryMapped(addr.Addr(), t.scope.hostMapper()) {
		return ""
	}
	return addr.String()
}

func (t *diagnosisDialTrace) beginSocket(network, address string) {
	at := t.now()
	addr, err := netip.ParseAddrPort(address)
	if err != nil || addr.Port() != t.port || t.port == 0 {
		return
	}
	addr = netip.AddrPortFrom(addr.Addr().Unmap(), addr.Port())
	t.mu.Lock()
	defer t.mu.Unlock()
	// UDP/DoH 解析请求也可能继承 context。只有本次入口已知的候选地址和
	// 节点端口都相符，才把 socket 计入入口尝试。
	if t.closed {
		return
	}
	attempts := &t.attempts
	eligible := t.allowed[addr.Addr()]
	if !eligible {
		if !strings.HasPrefix(network, "tcp") || t.scope == nil || t.scope.diagnostic != nil {
			return
		}
		// 内置 DNS 关闭时系统解析器可能绕过 lookup 回调。同端口记录暂存于
		// 内部，只有能从协议流取出同一真实 TCP 对端才对外展示。
		attempts = &t.unattributed
	}
	if len(*attempts) >= 64 {
		if eligible {
			t.skipped++
		}
		return
	}
	a := socketAttempt{network: network, address: addr, start: at}
	for i := range *attempts {
		open := &(*attempts)[i]
		if open.address == addr && open.network == network && open.end.IsZero() {
			// 标准回调以协议及端点标识尝试。完全相同的并发端点无法配对耗时。
			a.ambiguous, open.ambiguous = true, true
		}
	}
	*attempts = append(*attempts, a)
	if eligible {
		t.event(&t.connect, at, "running", "开始 "+strings.ToUpper(network)+" 拨号", t.visibleAddress(addr), nil)
	}
	// net.Dialer 从此回调返回后才执行该 socket 的实际连接。并发候选上报
	// 进度和等待记录锁的时间不能算作该 IP 的网络耗时。
	(*attempts)[len(*attempts)-1].start = t.now()
}

func (t *diagnosisDialTrace) endSocket(network, address string, dialErr error) {
	now := t.now()
	addr, err := netip.ParseAddrPort(address)
	if err != nil {
		return
	}
	addr = netip.AddrPortFrom(addr.Addr().Unmap(), addr.Port())
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	for i := range t.attempts {
		a := &t.attempts[i]
		if a.address != addr || a.network != network || !a.end.IsZero() {
			continue
		}
		a.end, a.success = now, dialErr == nil
		status, message := "ok", "TCP 套接字连接成功"
		if dialErr != nil {
			a.canceled = errors.Is(dialErr, context.Canceled)
			var timeout net.Error
			a.timedOut = errors.Is(dialErr, context.DeadlineExceeded) || errors.As(dialErr, &timeout) && timeout.Timeout()
			a.failure = visibleEntryText(redactLog(dialErr.Error()), t.scope.hostMapper())
			status, message = "error", "拨号失败："+a.failure
			if a.canceled && t.confirmedPeer.IsValid() && a.address != t.confirmedPeer {
				status, message = "info", "已采用其他入口，此拨号已取消"
			}
		} else if strings.HasPrefix(network, "udp") {
			message = "UDP 套接字已就绪，等待远端协议应答"
		}
		t.event(&t.connect, now, status, message, t.visibleAddress(addr), a.durationMS())
		return
	}
	for i := range t.unattributed {
		a := &t.unattributed[i]
		if a.address == addr && a.network == network && a.end.IsZero() {
			a.end, a.success = now, dialErr == nil
			return
		}
	}
}

// 固定独立竞速收到首个实际成功的回调，避免同时完成时用系统时钟精度来猜测先后。
func (t *diagnosisDialTrace) recordRaceResponse(address string) {
	peer, err := netip.ParseAddrPort(address)
	if err != nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.closed && !t.raceResponse.IsValid() {
		t.raceResponse = netip.AddrPortFrom(peer.Addr().Unmap(), peer.Port())
	}
}

// 其他拨号用完成时刻比较响应先后；独立竞速使用实际收到的首个成功回调。
func (t *diagnosisDialTrace) firstTCPSuccess() *socketAttempt {
	var first *socketAttempt
	for i := range t.attempts {
		a := &t.attempts[i]
		if !a.success || !strings.HasPrefix(a.network, "tcp") {
			continue
		}
		if t.raceResponse.IsValid() {
			if a.address == t.raceResponse {
				return a
			}
			continue
		}
		if first == nil || a.end.Before(first.end) {
			first = a
		}
	}
	return first
}

// 调用者持有 t.mu。只有真实 socket 的回调能生成拨号明细，未观测的 DNS 候选由报告单独补齐。
func (t *diagnosisDialTrace) connectionAttempts(selected netip.AddrPort, final bool) []DiagnosisConnectionAttempt {
	first := t.firstTCPSuccess()
	var stoppedAt time.Time
	if final {
		stoppedAt = t.now()
	}
	rows := make([]DiagnosisConnectionAttempt, 0, len(t.attempts))
	for i := range t.attempts {
		a := &t.attempts[i]
		address := t.visibleAddress(a.address)
		if address == "" {
			continue
		}
		row := DiagnosisConnectionAttempt{Address: address, Network: a.network, Status: "running", FirstResponse: a == first}
		if !a.ambiguous {
			switch {
			case a.canceled || a.timedOut:
				row.WaitUS = attemptMicroseconds(a.start, a.end)
			case !a.end.IsZero():
				row.setConnectionTime(a.start, a.end)
			case final:
				// 观察结束前没有完成回调，只能报告截至此时等待了多久。
				row.WaitUS = attemptMicroseconds(a.start, stoppedAt)
			}
		}
		switch {
		case a.protocolFailure != "":
			row.Status, row.Error = "protocol_failed", a.protocolFailure
		case a.success && a.address == selected:
			row.Status = "selected"
		case !a.end.IsZero() && !a.success && !a.canceled:
			row.Status, row.Error = "failed", a.failure
		case selected.IsValid() && a.address != selected && (a.success || a.canceled || final && a.end.IsZero()):
			row.Status = "discarded"
			if a.end.IsZero() {
				row.Error = "已采用其他入口，此拨号在诊断结束前未返回"
			}
		case a.success && strings.HasPrefix(a.network, "tcp"):
			row.Status = "succeeded"
		case a.canceled, a.success, final:
			row.Status, row.Error = "unconfirmed", a.failure
		}
		rows = append(rows, row)
	}
	return rows
}

func (a *socketAttempt) durationMS() *int64 {
	if a.ambiguous || a.end.IsZero() || a.canceled || a.timedOut {
		return nil
	}
	ms := a.end.Sub(a.start).Milliseconds()
	return &ms
}

// 使用同一次候选尝试的单调时钟起止点；没有发起的候选不生成耗时。
func attemptMicroseconds(start, end time.Time) *int64 {
	if start.IsZero() || end.IsZero() || end.Before(start) {
		return nil
	}
	us := end.Sub(start).Microseconds()
	return &us
}

func (a *DiagnosisConnectionAttempt) setConnectionTime(start, end time.Time) {
	a.DelayUS = attemptMicroseconds(start, end)
	if a.DelayUS != nil {
		ms := *a.DelayUS / 1000
		a.DelayMS = &ms
	}
}

// 有协议流后即可公布获选地址，即使目标请求仍在等待响应或稍后失败。
func (t *diagnosisDialTrace) confirmStream(conn net.Conn) {
	if t == nil || conn == nil {
		return
	}
	peer := conn.RemoteAddr()
	t.mu.Lock()
	if !t.closed && len(t.unattributed) > 0 {
		address := observedConnectionPeer(peer)
		if address != "" && physicalTCPPeer(conn) == address {
			for i := range t.unattributed {
				a := t.unattributed[i]
				if !a.success || a.address.String() != address {
					continue
				}
				visible := t.visibleAddress(a.address)
				t.attempts = append(t.attempts, a)
				t.event(&t.connect, a.start, "running", "开始 "+strings.ToUpper(a.network)+" 拨号", visible, nil)
				t.event(&t.connect, a.end, "ok", "底层 TCP 套接字与本次成功拨号的对端一致", visible, a.durationMS())
				break
			}
		}
		t.unattributed = nil
	}
	t.mu.Unlock()
	t.confirmPeer(peer)
}

// 仅接受操作系统 TCP 连接提供的对端；链式节点的下一层或虚拟协议流均不能作证。
func physicalTCPPeer(conn net.Conn) string {
	var layer any = conn
	for depth := 0; depth < 32 && layer != nil; depth++ {
		if depth > 0 {
			if _, ok := layer.(C.Conn); ok {
				return ""
			}
		}
		switch v := layer.(type) {
		case *net.TCPConn:
			return observedConnectionPeer(v.RemoteAddr())
		case interface{ Upstream() any }:
			layer = v.Upstream()
		case interface{ NetConn() net.Conn }:
			layer = v.NetConn()
		default:
			return ""
		}
	}
	return ""
}

func (t *diagnosisDialTrace) confirmPeer(peer net.Addr) {
	if t == nil || peer == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.confirmedPeer.IsValid() {
		return
	}
	for i := range t.attempts {
		a := &t.attempts[i]
		if a.success && a.address.String() == observedConnectionPeer(peer) {
			t.confirmedPeer = a.address
			t.event(&t.connect, time.Now(), "ok", "返回的连接对端与此成功拨号一致", t.visibleAddress(a.address), a.durationMS())
			return
		}
	}
}

// 协议移交流之前握手失败时，保留首个 TCP 响应者，
// 最终选定地址由后续成功完成握手的连接决定。
func (t *diagnosisDialTrace) protocolRejected(ip netip.Addr, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || !t.confirmedPeer.IsValid() || t.confirmedPeer.Addr() != ip {
		return
	}
	peer := t.confirmedPeer
	message := visibleEntryText(redactLog(err.Error()), t.scope.hostMapper())
	for i := len(t.attempts) - 1; i >= 0; i-- {
		if a := &t.attempts[i]; a.address == peer && a.success {
			a.protocolFailure = message
			break
		}
	}
	t.confirmedPeer = netip.AddrPort{}
	t.event(&t.connect, t.now(), "error", "TCP 已接通，节点协议建连失败："+message, t.visibleAddress(peer), nil)
}

func (t *diagnosisDialTrace) finish(result *NodeDiagnosis, peer net.Addr) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	t.closed = true
	// 多路复用会话可能继续持有创建时的 context。结束后不再经该引用保留
	// 全部配置、resolver、UI 进度回调和事件缓冲。
	defer func() {
		t.scope, t.report, t.allowed, t.resolved, t.attempts = nil, nil, nil, nil, nil
		t.unattributed = nil
		t.dns, t.connect = DiagnosisStep{}, DiagnosisStep{}
	}()
	dns := &result.Steps[0]
	if len(t.dns.Events) > 0 {
		dns.Events = append(dns.Events, t.dns.Events...)
		dns.Status, dns.Message, dns.Source, dns.Addresses, dns.DelayMS = t.dns.Status, t.dns.Message, t.dns.Source, t.dns.Addresses, t.dns.DelayMS
		dns.EntryAddressUnavailable = t.dns.EntryAddressUnavailable
		// 原窗口可能包含同域名的其他请求，不能沿用其上游、缓存命中或错误。
		dns.Upstreams, dns.Cached = nil, nil
		if len(dns.Addresses) > 0 {
			dns.Status = "ok"
		}
	}
	if len(t.attempts) == 0 {
		return
	}
	selected := observedConnectionPeer(peer)
	// 取得底层连接即可确定 TCP 竞速结果。即使后续 TLS 握手或认证失败，
	// 适配器未返回协议流，诊断仍保留已取得的 socket 信息。
	if t.confirmedPeer.IsValid() {
		selected = t.confirmedPeer.String()
	}
	first := t.firstTCPSuccess()
	var winner *socketAttempt
	var failures int
	var connectedTCP bool
	for i := range t.attempts {
		a := &t.attempts[i]
		if a.end.IsZero() {
			t.event(&t.connect, time.Now(), "info", "诊断结束时此尝试尚未返回", t.visibleAddress(a.address), nil)
			continue
		}
		if !a.success {
			if !a.canceled {
				failures++
			}
			continue
		}
		if a.address.String() == selected {
			winner = a
		}
		if strings.HasPrefix(a.network, "tcp") {
			connectedTCP = true
		}
	}
	step := &result.Steps[1]
	// 已观测到 socket 时，以连接事件为准，不从同域名的 DNS 窗口推断地址。
	step.ActualAddress = ""
	now := time.Now()
	if first != nil && len(t.attempts) > 1 {
		t.event(&t.connect, now, "info", "本次最先完成 TCP 建连", t.visibleAddress(first.address), first.durationMS())
	}
	if winner != nil {
		step.DelayMS = winner.durationMS()
		address := t.visibleAddress(winner.address)
		if address != "" {
			step.ActualAddress, step.ObservedAddress = address, address
			step.EntryAddressUnavailable = false
		}
		if !t.confirmedPeer.IsValid() {
			t.event(&t.connect, now, "ok", "协议返回的连接对端与此成功拨号一致", address, step.DelayMS)
		}
	}
	if t.skipped > 0 {
		t.event(&t.connect, now, "info", fmt.Sprintf("已记录前 64 次尝试，另有 %d 次超过明细上限", t.skipped), "", nil)
	}
	var selectedPeer netip.AddrPort
	if winner != nil {
		selectedPeer = winner.address
	}
	step.ConnectionAttempts = t.connectionAttempts(selectedPeer, true)
	step.Events = append(step.Events, t.connect.Events...)
	switch {
	case connectedTCP:
		step.Status, step.Message = "ok", fmt.Sprintf("已观察到 TCP 建连成功，共尝试 %d 次", len(t.attempts))
		if winner == nil {
			step.DelayMS = nil
		}
	case failures == len(t.attempts):
		step.Status, step.Message = "error", "本次观测到的入口拨号均失败"
	case step.Status == "not_executed":
		step.Status, step.Message = "not_observable", "已观察到入口拨号，诊断结束前未确认其结果"
	}
	if t.report != nil {
		// 后完成的并发尝试可能失败，汇总时以实际成功且返回的连接为准。
		// 已经逐条上报过事件，此处只更新阶段结论。
		t.report(DiagnosisStep{ID: "entry_connect", Status: step.Status, Message: step.Message, DelayMS: step.DelayMS,
			ActualAddress: step.ActualAddress, ObservedAddress: step.ObservedAddress, ConnectionAttempts: step.ConnectionAttempts})
	}
}
