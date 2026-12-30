package coreadapter

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	C "github.com/metacubex/mihomo/constant"
)

// 入口复用独立测速的配置合成、启动取消和资源等待。报告不会写入任何节点健康历史。
func (e *Engine) previewNodeDiagnosis(opt nodeDiagnosisOptions, live *diagnosisRun) (NodeDiagnosis, error) {
	value, err := e.previewProbe(previewDelayOptions{Config: opt.Config, CustomOverride: opt.CustomOverride, Name: opt.Name, Revision: opt.Revision, URL: opt.URL, Timeout: opt.Timeout, ChainSelections: opt.ChainSelections}, live)
	if err != nil {
		return NodeDiagnosis{}, err
	}
	return value.(NodeDiagnosis), nil
}

func diagnosePreviewNode(ctx context.Context, opt previewDelayOptions, config []byte, route previewRoute, concurrent bool, live *diagnosisRun) (NodeDiagnosis, error) {
	node, network, lookup := route.entry, route.network, route.lookup
	kind, _ := node["type"].(string)
	server, _ := node["server"].(string)
	ctx = context.WithValue(ctx, previewDNSDiagnosticKey{}, &previewDNSDiagnostic{host: entryDomainKey(server), live: live})
	live.setType(kind)
	quic := kind == "tuic" || kind == "hysteria2"
	var d *previewDialer
	var probe C.Proxy
	if !quic {
		d = &previewDialer{ctx: ctx, network: network, lookup: lookup, concurrent: concurrent, raceAll: true, connections: map[*previewConn]struct{}{}}
		wire, finishDial := wrapDiagnosisDialer(node, d, live.record)
		proxy, err := parsePreviewTCPNode(node, wire, lookup)
		if err != nil {
			d.close()
			return NodeDiagnosis{}, failure("INVALID_CONFIG", "节点未通过 Mihomo 协议解析，请检查配置", false)
		}
		defer func() { d.close(); _ = proxy.Close() }()
		probe = &tlsDiagnosticProxy{Proxy: proxy, finish: finishDial}
		if len(route.via) > 0 {
			chain, release, err := openDiagnosisChain(probe, route.via, nil, live)
			if err != nil {
				return NodeDiagnosis{}, err
			}
			defer release()
			probe = chain
			kind = diagnosticPathType(chain.hops)
			live.setType(kind)
		}
	}
	// 配置合成/解析完成后才开始计算网络超时。
	started := time.Now().UTC().Format(time.RFC3339Nano)
	netCtx, cancel := context.WithTimeout(ctx, time.Duration(opt.Timeout)*time.Millisecond)
	defer cancel()
	netCtx, entry, err := resolvePreviewDiagnosisDNS(netCtx, lookup, server, live)
	if err != nil {
		return NodeDiagnosis{Name: opt.Name, Type: kind, Status: "error", StartedAt: started, Error: err.Error()}, nil
	}
	if quic {
		return diagnosePreviewQUIC(netCtx, opt, route, live)
	}
	var ips []netip.Addr
	if staged, _ := netCtx.Value(previewDiagnosisAnswersKey{}).(*previewDiagnosisAnswers); staged != nil {
		ips, _ = staged.lookup(server, "ip")
	}
	stop := context.AfterFunc(netCtx, d.close)
	defer stop()
	report := diagnoseProxy(netCtx, probe, opt.URL,
		diagnosisDNSOptions{Config: config, Preview: true, Live: live, EntryDNS: entry, EntryIPs: ips})
	report.Name = opt.Name
	return report, nil
}

type previewDiagnosticQUICProxy struct {
	C.Proxy
	entry string
	trace *previewUDPTrace
}

func (p previewDiagnosticQUICProxy) Addr() string { return p.entry }
func (p previewDiagnosticQUICProxy) diagnosisQUICPeer(bool) string {
	if peer := p.trace.replyPeer.Load(); peer != nil {
		return peer.String()
	}
	return ""
}

func (p previewDiagnosticQUICProxy) DialContext(ctx context.Context, m *C.Metadata) (C.Conn, error) {
	c, err := p.Proxy.DialContext(ctx, m)
	if err != nil {
		return nil, err
	}
	return previewQUICStream{c}, nil
}

// QUIC 库暴露的 RemoteAddr 是内部占位地址。真实对端从已连接的 UDP 套接字和返回的数据报取得。
type previewQUICStream struct{ C.Conn }

func (previewQUICStream) RemoteAddr() net.Addr              { return nil }
func (s previewQUICStream) diagnosisProtocolConn() net.Conn { return s.Conn }

const previewUDPReply = "该 UDP 入口已返回首个数据报"

type previewDNSDiagnosticKey struct{}
type previewDNSDiagnostic struct {
	mu         sync.Mutex
	host       string
	live       *diagnosisRun
	servers    []string
	sources    map[string][]string
	ttl        map[string]uint32
	byResolver diagnosisResolverAnswers
}

// 私有解析器选中该地址族的应答后才记录上游。入口结果不包含引导查询，
// DNS 地址的路径及认证参数沿用在线诊断的同一处理方式。
func (d *previewDNSDiagnostic) answer(host, family string, endpoint previewDNSEndpoint, index int, ips []netip.Addr, ttl map[string]uint32) {
	if d.host != entryDomainKey(host) {
		return
	}
	server := endpoint.label()
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.sources == nil {
		d.sources = make(map[string][]string)
		d.ttl = make(map[string]uint32)
		d.byResolver = make(diagnosisResolverAnswers)
	}
	key := diagnosisResolverKey{upstream: server, index: index}
	d.byResolver.add(key, "", nil)
	for _, ip := range ips {
		address := ip.Unmap().String()
		if !slices.Contains(d.sources[address], server) {
			d.sources[address] = append(d.sources[address], server)
		}
		if value, ok := ttl[address]; ok {
			d.byResolver.add(key, address, &value)
			old, exists := d.ttl[address]
			if !exists || value < old {
				d.ttl[address] = value
			}
		} else {
			d.byResolver.add(key, address, nil)
		}
	}
	if !slices.Contains(d.servers, server) {
		d.servers = append(d.servers, server)
	}
	if len(ips) == 0 {
		return
	}
	message := family + " 应答来自 " + server
	d.live.record(DiagnosisStep{ID: "entry_dns", Status: "running", Message: message, Source: "resolver", Upstreams: slices.Clone(d.servers), Events: []DiagnosisEvent{{At: time.Now().UTC().Format(time.RFC3339Nano), Status: "ok", Message: message}}})
}

func diagnosePreviewQUIC(ctx context.Context, opt previewDelayOptions, route previewRoute, live *diagnosisRun) (NodeDiagnosis, error) {
	node, network, lookup := route.entry, route.network, route.lookup
	now := time.Now().UTC().Format(time.RFC3339Nano)
	report := NodeDiagnosis{Name: opt.Name, Type: node["type"].(string), Status: "error", StartedAt: now}
	addresses, err := previewQUICAddresses(ctx, node, network, lookup)
	if err != nil {
		report.Error = visibleEntryText(redactLog(err.Error()), nil)
		live.note("entry_connect", "not_observable", report.Error, nil)
		return report, nil
	}
	var visible []string
	for _, ip := range addresses {
		if !entryMapped(ip, nil) {
			visible = append(visible, ip.String())
		}
	}
	if lookup == nil {
		status, message := "ok", "配置指定入口地址，无需解析"
		if len(visible) == 0 {
			status, message = "not_observable", "本次入口没有可展示的真实 IP 地址"
		}
		live.record(DiagnosisStep{ID: "entry_dns", Status: status, Message: message, Source: "literal", Addresses: visible, EntryAddressUnavailable: len(visible) == 0})
	}
	type candidate struct {
		addr   string
		report NodeDiagnosis
		run    *diagnosisRun
	}
	port := uint16(node["port"].(int))
	attempts := make([]DiagnosisConnectionAttempt, 0, len(visible))
	byAddress := make(map[string]int, len(visible))
	for _, ip := range addresses {
		if !entryMapped(ip, nil) {
			address := netip.AddrPortFrom(ip, port).String()
			byAddress[address] = len(attempts)
			attempts = append(attempts, DiagnosisConnectionAttempt{Address: address, Network: "udp", Status: "not_observed"})
		}
	}
	var firstAddress string
	var firstReplyAt time.Time
	clock := newDiagnosisClock()
	var mostAdvanced candidate
	var failureStage int
	var responseMu sync.Mutex
	// 与候选结果共用锁，每次发布新的完整快照，防止并行回调覆盖另一候选的结果。
	publishAttempts := func() {
		live.record(DiagnosisStep{ID: "entry_connect", Status: "running", Message: "正在诊断 QUIC 候选入口", ConnectionAttempts: slices.Clone(attempts)})
	}
	best, err := racePreviewQUIC(ctx, addresses, func(work context.Context, ip netip.Addr) (result candidate, resultErr error) {
		entry := netip.AddrPortFrom(ip, port)
		address := entry.String()
		if entryMapped(ip, nil) {
			address = ""
		}
		attemptIndex, visibleAttempt := byAddress[address]
		if visibleAttempt {
			responseMu.Lock()
			attempts[attemptIndex].Status = "running"
			publishAttempts()
			responseMu.Unlock()
		}
		// 并发候选各自拥有握手与鉴权状态。进行中只转发带候选标识的事件，终态采用获选连接的结论。
		child := &diagnosisRun{value: NodeDiagnosis{Name: opt.Name, Type: report.Type, Status: "running", StartedAt: now}}
		child.forward = func(step DiagnosisStep) {
			if step.ID == "entry_dns" {
				return
			}
			events := slices.Clone(step.Events)
			for i := range events {
				if step.ID != "node_tls" {
					events[i].Address = address
				}
			}
			live.record(DiagnosisStep{ID: step.ID, Status: "running", Message: "正在诊断 QUIC 候选入口", HandshakeAddress: step.HandshakeAddress, Events: events})
		}
		var firstCandidateReply, finished time.Time
		udpTrace := &previewUDPTrace{run: child, now: clock, response: func(sentAt, receivedAt time.Time) {
			responseMu.Lock()
			defer responseMu.Unlock()
			if visibleAttempt && (firstCandidateReply.IsZero() || receivedAt.Before(firstCandidateReply)) {
				firstCandidateReply = receivedAt
				attempts[attemptIndex].setConnectionTime(sentAt, receivedAt)
			}
			// 记录到达顺序，后启动的候选即使往返耗时更短，也不能被标为最先收到。
			if firstReplyAt.IsZero() || receivedAt.Before(firstReplyAt) {
				if previous, ok := byAddress[firstAddress]; ok {
					attempts[previous].FirstResponse = false
				}
				firstReplyAt, firstAddress = receivedAt, address
				if visibleAttempt {
					attempts[attemptIndex].FirstResponse = true
				}
			}
			publishAttempts()
		}}
		defer func() {
			if visibleAttempt {
				responseMu.Lock()
				row := &attempts[attemptIndex]
				sentAt := udpTrace.sentAt.Load()
				if sentAt != nil && udpTrace.replyPeer.Load() == nil {
					row.WaitUS = attemptMicroseconds(*sentAt, finished)
				}
				switch {
				case resultErr == nil && result.report.Status == "success":
					row.Status = "succeeded"
				case resultErr != nil && sentAt != nil && udpTrace.replyPeer.Load() == nil && errors.Is(ctx.Err(), context.DeadlineExceeded):
					row.Status, row.Error = "failed", "未收到入口数据报（超时）"
				case resultErr == nil || errors.Is(resultErr, context.Canceled) || errors.Is(work.Err(), context.Canceled):
					// 已回收但尚无结论的候选待竞速结束后确认是否未采用。
					row.Status = "unconfirmed"
				default:
					row.Status, row.Error = "failed", visibleEntryText(redactLog(resultErr.Error()), nil)
				}
				publishAttempts()
				responseMu.Unlock()
			}
			if resultErr == nil {
				return
			}
			// 全部失败时保留走得最远的候选；一个无应答地址超时不能盖过另一地址明确的证书或鉴权错误。
			stage := 1
			if child.hasStatus("entry_connect", "ok") {
				stage = 2
			}
			for index, key := range []string{"node_tls", "authentication", "target_tls", "url_test"} {
				if child.hasStatus(key, "error") {
					stage = 3 + index
				}
			}
			responseMu.Lock()
			if stage > failureStage {
				mostAdvanced, failureStage = result, stage
			}
			responseMu.Unlock()
		}()
		child.note("entry_connect", "running", "开始 QUIC 候选尝试", nil)
		proxy, closeCandidate, e := newPreviewQUICCandidate(work, node, ip, udpTrace)
		if e != nil {
			child.note("protocol", "error", e.Error(), nil)
			return candidate{addr: address, run: child, report: NodeDiagnosis{Status: "error", Error: e.Error()}}, e
		}
		defer closeCandidate()
		var probe C.Proxy = previewDiagnosticQUICProxy{proxy, entry.String(), udpTrace}
		if len(route.via) > 0 {
			chain, release, err := openDiagnosisChain(probe, route.via, nil, child)
			if err != nil {
				child.note("chain", "error", err.Error(), nil)
				return candidate{addr: address, run: child, report: NodeDiagnosis{Status: "error", Error: err.Error()}}, err
			}
			defer release()
			probe = chain
		}
		value := diagnoseProxy(work, probe, opt.URL, diagnosisDNSOptions{Preview: true, Live: child})
		finished = clock() // 不计入之后关闭连接或回收其他候选的耗时。
		if value.Status != "success" {
			e = errors.New(value.Error)
			if udpTrace.sentAt.Load() != nil && udpTrace.replyPeer.Load() == nil && !errors.Is(work.Err(), context.Canceled) {
				child.note("entry_connect", "error", "已向此 UDP 入口发送数据，结束前未收到对端数据报", nil)
			}
		}
		return candidate{address, value, child}, e
	})
	// racePreviewQUIC 在返回前等待全部候选完成，因此可安全读取其局部报告。
	responseMu.Lock()
	if err != nil && mostAdvanced.run != nil {
		best = mostAdvanced
	}
	for i := range attempts {
		row := &attempts[i]
		switch {
		case err == nil && row.Address == best.addr:
			row.Status = "selected"
		case err == nil && row.Status != "failed" && row.Status != "not_observed":
			row.Status = "discarded"
		case row.Status == "running":
			row.Status = "unconfirmed"
		}
	}
	finalAttempts := slices.Clone(attempts)
	responseMu.Unlock()
	if best.run != nil {
		if len(route.via) > 0 && best.report.Type != "" {
			report.Type = best.report.Type
			live.setType(report.Type)
		}
		best.run.mu.Lock()
		steps := slices.Clone(best.run.value.Steps)
		best.run.mu.Unlock()
		for _, step := range steps {
			if step.ID == "entry_dns" {
				continue
			}
			step.Events = nil
			step.ActualAddress, step.ObservedAddress = "", ""
			if step.ID == "entry_connect" {
				step.ConnectionAttempts = finalAttempts
			}
			live.record(step)
		}
		report.Status, report.Delay, report.Error = best.report.Status, best.report.Delay, best.report.Error
	}
	if err != nil {
		report.Status = "error"
		if report.Error == "" {
			report.Error = visibleEntryText(redactLog(err.Error()), nil)
		}
		if best.run == nil {
			live.note("protocol", "error", "QUIC 候选未完成："+report.Error, nil)
		}
		report.Steps = []DiagnosisStep{{ID: "entry_connect", ConnectionAttempts: finalAttempts}}
		return report, nil
	}
	live.record(DiagnosisStep{ID: "entry_connect", Status: "ok", Message: "该 QUIC 候选完成本次端到端请求", ActualAddress: best.addr, ObservedAddress: best.addr,
		ConnectionAttempts: finalAttempts, Events: []DiagnosisEvent{{At: time.Now().UTC().Format(time.RFC3339Nano), Status: "ok", Address: best.addr, Message: "最终选定入口"}}})
	return report, nil
}
