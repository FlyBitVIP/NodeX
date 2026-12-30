package coreadapter

import (
	"context"
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/metacubex/http/httptrace"
	mtls "github.com/metacubex/tls"
)

type DiagnosisEvent struct {
	At                   string `json:"at"`
	Status               string `json:"status"`
	Message              string `json:"message"`
	Address              string `json:"address,omitempty"`
	DelayMS              *int64 `json:"delayMs,omitempty"`
	PacketTTLUnavailable bool   `json:"packetTtlUnavailable,omitempty"`
}

// 诊断调用先返回句柄。随后读取不可变快照，串行工作的原生桥也能在拨号尚未结束时看到进展。
type diagnosisJobs struct {
	mu    sync.Mutex
	items map[string]*diagnosisRun
}
type diagnosisRun struct {
	mu    sync.Mutex
	value NodeDiagnosis
	err   error
	ended time.Time
	scope *dnsResolverScope
	// 仅离线 QUIC 竞速的子报告使用；展示实际候选，同时保持各条握手的结果独立。
	forward func(DiagnosisStep)
}

var validDiagnosisID = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,100}$`)

func (e *Engine) startDiagnostic(opt nodeDiagnosisOptions) (any, error) {
	if !validDiagnosisID.MatchString(opt.RequestID) {
		return nil, failure("INVALID_REQUEST", "诊断请求标识无效", false)
	}
	jobs := &e.diagnoses
	jobs.mu.Lock()
	defer jobs.mu.Unlock()
	if jobs.items == nil {
		jobs.items = make(map[string]*diagnosisRun)
	}
	now := time.Now()
	var oldestID string
	var oldestTime time.Time
	for id, r := range jobs.items {
		r.mu.Lock()
		end := r.ended
		r.mu.Unlock()
		// 已完成的结果可等前端从后台恢复后继续读取。队列满时才回收最早完成的一份。
		if !end.IsZero() && (oldestTime.IsZero() || end.Before(oldestTime)) {
			oldestID, oldestTime = id, end
		}
	}
	if jobs.items[opt.RequestID] != nil {
		return nil, failure("INVALID_REQUEST", "诊断请求标识重复", false)
	}
	if len(jobs.items) >= 32 {
		if oldestID == "" {
			return nil, failure("DELAY_BUSY", "正在进行的诊断过多", true)
		}
		delete(jobs.items, oldestID)
	}
	initial := NodeDiagnosis{RequestID: opt.RequestID, Name: opt.Name, Type: "待识别", StartedAt: now.UTC().Format(time.RFC3339Nano), Status: "running", Steps: []DiagnosisStep{}}
	run := &diagnosisRun{value: initial}
	jobs.items[opt.RequestID] = run
	go func() {
		var result NodeDiagnosis
		var err error
		defer func() {
			if recover() != nil {
				err = failure("CORE_PANIC", "节点诊断异常终止", true)
			}
			run.complete(result, err)
		}()
		if opt.Config != "" {
			result, err = e.previewNodeDiagnosis(opt, run)
		} else {
			result, err = e.runNodeDiagnosis(opt, run)
		}
	}()
	return initial, nil
}

func (e *Engine) diagnosisProgress(payload string) (any, error) {
	var opt struct {
		RequestID string `json:"requestId"`
	}
	if err := decodePayload(payload, &opt); err != nil {
		return nil, err
	}
	e.diagnoses.mu.Lock()
	run := e.diagnoses.items[opt.RequestID]
	e.diagnoses.mu.Unlock()
	if run == nil {
		return nil, failure("DIAGNOSIS_EXPIRED", "内核中找不到本次诊断记录，可重新诊断", true)
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	if run.err != nil {
		return nil, run.err
	}
	value := run.value
	value.Steps = slices.Clone(value.Steps)
	// 步骤的事件切片在更新时重新分配，IPC 编码无需持锁。
	return value, nil
}

func (r *diagnosisRun) setType(name string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.value.Type = name
}

func (r *diagnosisRun) record(step DiagnosisStep) {
	if r.forward != nil {
		r.forward(step)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.ended.IsZero() {
		return
	}
	mapper := r.scope.hostMapper()
	step.Message = visibleEntryText(redactLog(step.Message), mapper)
	if step.HandshakeAddress != nil && visibleEntryText(*step.HandshakeAddress, mapper) != *step.HandshakeAddress {
		step.HandshakeAddress = new(string)
	}
	step.Events = slices.Clone(step.Events)
	for i := range step.Events {
		event := &step.Events[i]
		event.Message = visibleEntryText(redactLog(event.Message), mapper)
		if visibleEntryText(event.Address, mapper) != event.Address {
			event.Address = ""
		}
	}
	step.ConnectionAttempts = slices.Clone(step.ConnectionAttempts)
	step.ConnectionAttempts = slices.DeleteFunc(step.ConnectionAttempts, func(attempt DiagnosisConnectionAttempt) bool {
		return visibleEntryText(attempt.Address, mapper) != attempt.Address
	})
	for i := range step.ConnectionAttempts {
		row := &step.ConnectionAttempts[i]
		row.Error = visibleEntryText(redactLog(row.Error), mapper)
	}
	index := slices.IndexFunc(r.value.Steps, func(s DiagnosisStep) bool { return s.ID == step.ID })
	if step.Status == "info" {
		// 明细可以是补充信息，但 IPC 的阶段状态必须表达当前已取得的结论。
		step.Status = "not_observable"
		if index >= 0 {
			old := r.value.Steps[index]
			if old.Status == "ok" || old.Status == "error" {
				step.Status, step.Message = old.Status, old.Message
			}
		}
	}
	if index < 0 {
		r.value.Steps = append(r.value.Steps, step)
		return
	}
	old := r.value.Steps[index]
	// 保留最先发生的明细和最新结果，防止某些协议重试产生无界事件。
	events := slices.Clone(old.Events)
	events = append(events, step.Events...)
	if len(events) > 128 {
		events = append(events[:127], events[len(events)-1])
	}
	step.Events = events
	// 后续协商参数可能未携带地址。只有属于另一条握手的观察才能替换原对端。
	if step.HandshakeAddress == nil {
		step.HandshakeAddress = old.HandshakeAddress
	}
	if step.ActualAddress == "" {
		step.ActualAddress = old.ActualAddress
	}
	if step.ObservedAddress == "" {
		step.ObservedAddress = old.ObservedAddress
	}
	if len(step.Addresses) == 0 {
		step.Addresses = old.Addresses
	}
	if step.Resolution == nil {
		step.Resolution = old.Resolution
	}
	if step.ConnectionAttempts == nil {
		step.ConnectionAttempts = old.ConnectionAttempts
	}
	if len(step.Upstreams) == 0 {
		step.Upstreams = old.Upstreams
	}
	if step.Source == "" {
		step.Source = old.Source
	}
	if step.DelayMS == nil {
		step.DelayMS = old.DelayMS
	}
	r.value.Steps[index] = step
}

func (r *diagnosisRun) hasStatus(id, status string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.ContainsFunc(r.value.Steps, func(s DiagnosisStep) bool { return s.ID == id && s.Status == status })
}

func (r *diagnosisRun) protocolRejection() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, step := range r.value.Steps {
		if (step.ID == "protocol" || step.ID == "authentication" || step.ID == "chain") && step.Status == "error" {
			return step.Message
		}
	}
	return ""
}

func (r *diagnosisRun) note(id, status, message string, delay *int64) {
	r.record(DiagnosisStep{ID: id, Status: status, Message: message, DelayMS: delay,
		Events: []DiagnosisEvent{{At: time.Now().UTC().Format(time.RFC3339Nano), Status: status, Message: message, DelayMS: delay, PacketTTLUnavailable: id == "node_tls"}}})
}

func (r *diagnosisRun) noteNodeTLS(status, message, address string) {
	r.record(DiagnosisStep{ID: "node_tls", Status: status, Message: message, HandshakeAddress: &address,
		Events: []DiagnosisEvent{{At: time.Now().UTC().Format(time.RFC3339Nano), Status: status, Message: message, Address: address, PacketTTLUnavailable: true}}})
}

func (r *diagnosisRun) complete(result NodeDiagnosis, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.err, r.ended = err, time.Now()
	mapper := r.scope.hostMapper()
	r.scope = nil // 仅保留可展示的结果，释放这代配置的 resolver、provider 和映射表。
	if err != nil {
		return
	}
	r.value.Delay, r.value.Error, r.value.Status = result.Delay, result.Error, result.Status
	r.value.FinishedAt = r.ended.UTC().Format(time.RFC3339Nano)
	// 基础报告包含五个固定阶段。仅合并有数据的 DNS 和对端事件，保留各自的时间与来源。
	for _, s := range result.Steps {
		switch s.ID {
		case "node_tls":
			if s.Status == "proven_by_request" && !slices.ContainsFunc(r.value.Steps, func(step DiagnosisStep) bool { return step.ID == "node_tls" }) {
				// 复用或无法打开协议内部会话时，保留该阶段，但不能把入口流的地址填为本次握手地址。
				index := slices.IndexFunc(r.value.Steps, func(step DiagnosisStep) bool { return step.ID != "entry_connect" && step.ID != "entry_dns" })
				if index < 0 {
					index = len(r.value.Steps)
				}
				r.value.Steps = slices.Insert(r.value.Steps, index, s)
			}
		case "entry_dns":
			if len(s.Addresses) == 0 && s.Resolution == nil && s.Reference == nil && len(s.Upstreams) == 0 {
				continue
			}
			i := slices.IndexFunc(r.value.Steps, func(old DiagnosisStep) bool { return old.ID == s.ID })
			if i < 0 {
				r.value.Steps = append(r.value.Steps, s)
			} else {
				old := &r.value.Steps[i]
				if s.Reference != nil {
					old.Reference = s.Reference
				}
				if s.Resolution != nil {
					old.Resolution = s.Resolution
				}
				if len(s.Events) > 0 {
					old.Addresses, old.Source, old.Cached, old.DelayMS = s.Addresses, s.Source, s.Cached, s.DelayMS
					old.Status, old.Message = s.Status, s.Message
				} else if old.Status == "running" && len(old.Events) == 0 && s.Resolution != nil {
					// 只有补充查询数据时显示其完成情况，不能算作正式拨号已取得 DNS 答案。
					old.Status, old.Message = s.Status, s.Message
				}
			}
		case "entry_connect":
			i := slices.IndexFunc(r.value.Steps, func(old DiagnosisStep) bool { return old.ID == s.ID })
			if i >= 0 {
				if len(s.Events) > 0 {
					r.value.Steps[i].Status = s.Status
					r.value.Steps[i].Message = s.Message
					r.value.Steps[i].DelayMS = s.DelayMS
				}
				if s.ActualAddress != "" {
					r.value.Steps[i].ActualAddress = s.ActualAddress
				}
				if s.ObservedAddress != "" {
					r.value.Steps[i].ObservedAddress = s.ObservedAddress
				}
				if s.ConnectionAttempts != nil {
					r.value.Steps[i].ConnectionAttempts = s.ConnectionAttempts
				}
			} else if s.ActualAddress != "" || s.ObservedAddress != "" {
				r.value.Steps = append(r.value.Steps, DiagnosisStep{ID: s.ID, Status: "ok", Message: "本次协议流返回的对端", ActualAddress: s.ActualAddress, ObservedAddress: s.ObservedAddress,
					ConnectionAttempts: s.ConnectionAttempts})
			}
		}
	}
	dnsIndex := slices.IndexFunc(r.value.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_dns" })
	if dnsIndex >= 0 {
		dns := r.value.Steps[dnsIndex]
		connectIndex := slices.IndexFunc(r.value.Steps, func(s DiagnosisStep) bool { return s.ID == "entry_connect" })
		if connectIndex >= 0 {
			step := &r.value.Steps[connectIndex]
			step.ConnectionAttempts = withUnobservedEntryIPs(dns, step.ConnectionAttempts, func(ip netip.Addr) bool { return entryMapped(ip, mapper) })
		}
	}
	for i := range r.value.Steps {
		s := &r.value.Steps[i]
		if s.Status == "running" {
			s.Status = "not_observable"
			s.Message = "本次诊断结束前未收到该阶段的独立完成事件"
		}
	}
}

// 补查可能得到未参与拨号的地址。为这些 IP 保留一行，不能当作拨过号或失败。
func withUnobservedEntryIPs(dns DiagnosisStep, attempts []DiagnosisConnectionAttempt, isMapped func(netip.Addr) bool) []DiagnosisConnectionAttempt {
	seen := make(map[netip.Addr]bool, len(attempts))
	for _, attempt := range attempts {
		if endpoint, err := netip.ParseAddrPort(attempt.Address); err == nil {
			seen[endpoint.Addr().Unmap()] = true
		}
	}
	answerLists := [][]string{dns.Addresses}
	if dns.Resolution != nil {
		answerLists = append(answerLists, dns.Resolution.Addresses)
	}
	rows := slices.Clone(attempts)
	for _, values := range answerLists {
		for _, value := range values {
			ip, err := netip.ParseAddr(value)
			if err != nil || seen[ip.Unmap()] || isMapped(ip) {
				continue
			}
			ip = ip.Unmap()
			seen[ip] = true
			rows = append(rows, DiagnosisConnectionAttempt{Address: ip.String(), Status: "not_observed"})
		}
	}
	return rows
}

type diagnosisTargetTLSKey struct{}

// 此跟踪仅挂到节点流上的测试请求，目标站握手与节点 TLS 分开记时。
func (r *diagnosisRun) requestContext(ctx context.Context) context.Context {
	var start time.Time
	ctx = context.WithValue(ctx, diagnosisTargetTLSKey{}, true)
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		TLSHandshakeStart: func() { start = time.Now(); r.note("target_tls", "running", "开始与测试站点协商 TLS", nil) },
		TLSHandshakeDone: func(s mtls.ConnectionState, err error) {
			var elapsed *int64
			if !start.IsZero() {
				ms := time.Since(start).Milliseconds()
				elapsed = &ms
			}
			if err != nil {
				r.note("target_tls", "error", "测试站点 TLS 未完成："+redactLog(err.Error()), elapsed)
				return
			}
			sni := handshakeText(s.ServerName)
			if sni == "" {
				sni = "未发送"
			}
			r.note("target_tls", "ok", fmt.Sprintf("%s · %s · SNI %s · 协商 ALPN %s", mtls.VersionName(s.Version), mtls.CipherSuiteName(s.CipherSuite), sni, negotiatedALPN(s.NegotiatedProtocol)), elapsed)
		},
		WroteRequest: func(w httptrace.WroteRequestInfo) {
			if w.Err != nil {
				r.note("url_test", "error", "写入 HEAD 请求失败："+redactLog(w.Err.Error()), nil)
				return
			}
			r.note("url_test", "running", "已通过节点发出 HEAD 请求，等待响应", nil)
		},
		GotFirstResponseByte: func() { r.note("url_test", "running", "已收到测试站点的首个响应字节", nil) },
	})
}
