package coreadapter

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
	"golang.org/x/net/proxy"
)

func TestConnectionPageIsolatedClose(t *testing.T) {
	e := featureEngine(t, "rules: ['MATCH,DIRECT']\n")
	a, b := startEcho(t), startEcho(t)
	cancel, keep := connectSocks(t, a, e.port), connectSocks(t, b, e.port)
	t.Cleanup(func() { cancel.Close(); keep.Close() })
	assertEcho(t, cancel, "cancel")
	assertEcho(t, keep, "keep")
	read := func(tab string) connectionPage {
		t.Helper()
		raw, _ := json.Marshal(connectionQuery{Tab: tab, Sort: "time", Search: a.String() + " direct TCP"})
		reply, err := e.invoke("core.connectionPage", string(raw))
		if err != nil {
			t.Fatal(err)
		}
		return reply.(connectionPage)
	}
	active := read("active")
	if active.Active < 2 || active.Matched != 1 || active.Rows[0].Destination != a.String() || active.Rows[0].Inbound == "" {
		t.Fatalf("活动连接与筛选结果不匹配：%+v", active)
	}
	id := active.Rows[0].ID
	closeOne := func(instance, id string) error {
		request, _ := json.Marshal(map[string]string{"instanceId": instance, "id": id})
		_, err := e.invoke("core.closeConnection", string(request))
		return err
	}
	if closeOne("stale", id) == nil || closeOne(e.instanceID, "") == nil {
		t.Fatal("必须拒绝其他内核实例或缺少 UUID 的关闭请求")
	}
	assertEcho(t, cancel, "still alive")
	if read("closed").Matched != 0 {
		t.Fatal("活动连接出现在已关闭页")
	}
	if err := closeOne(e.instanceID, id); err != nil {
		t.Fatal(err)
	}
	cancel.SetReadDeadline(time.Now().Add(time.Second))
	var probe [1]byte
	if _, err := cancel.Read(probe[:]); err == nil {
		t.Fatal("所选连接的 TCP 流未关闭")
	}
	assertEcho(t, keep, "other connection still works")
	if read("active").Matched != 0 {
		t.Fatal("已关闭的 UUID 仍在活动页")
	}
	closed := read("closed")
	if len(closed.Rows) != 1 || closed.Rows[0].ID != id || closed.Rows[0].Upload != int64(len("cancelstill alive")) || closed.Rows[0].Download != closed.Rows[0].Upload {
		t.Fatalf("已关闭页缺少最终双向计数：%+v", closed)
	}
	if err := closeOne(e.instanceID, id); err != nil {
		t.Fatal("自然关闭或重复关闭应幂等", err)
	}
}

func TestConnectionPageSortingAndPageBounds(t *testing.T) {
	e := NewEngine()
	start := time.Now()
	for i := 0; i < 205; i++ {
		info := &statistic.TrackerInfo{Metadata: &C.Metadata{Host: "node.example", DstPort: 443}, Start: start.Add(time.Duration(i) * time.Second)}
		binary.BigEndian.PutUint32(info.UUID[12:], uint32(i+1))
		info.UploadTotal.Store(int64(204 - i))
		e.recentRequests.observe(info)
	}
	run := func(q connectionQuery) connectionPage {
		t.Helper()
		raw, _ := json.Marshal(q)
		page, err := e.connectionPageLocked(string(raw))
		if err != nil {
			t.Fatal(err)
		}
		return page
	}
	page := run(connectionQuery{Tab: "closed", Sort: "time", Page: 10000})
	if page.Page != 2 || page.Matched != 205 || len(page.Rows) != 5 || page.Rows[0].Upload != 4 {
		t.Fatalf("越界页错误：%+v", page)
	}
	for _, sortBy := range []string{"upload", "traffic"} {
		page = run(connectionQuery{Tab: "closed", Sort: sortBy, Descending: true, Page: 1})
		if len(page.Rows) != 100 || page.Rows[0].Upload != 104 || page.Rows[99].Upload != 5 {
			t.Fatal("降序分页失序", sortBy)
		}
	}
	page = run(connectionQuery{Tab: "closed", Sort: "download", Search: "other.example"})
	if page.Closed != 205 || page.Matched != 0 || len(page.Rows) != 0 {
		t.Fatal("筛选应保留标签计数")
	}
}

func TestConnectionPageMatchesDomainAndResolvedAddress(t *testing.T) {
	const host = "connection.example.invalid"
	echo := startEcho(t)
	ruleDNS := startFeatureDNS(t, "127.0.0.2")
	directDNS := startFeatureDNS(t, "127.0.0.1")
	e := featureEngine(t, fmt.Sprintf("dns:\n  enable: true\n  enhanced-mode: fake-ip\n  nameserver: ['%s']\n  direct-nameserver: ['%s']\nrules: ['IP-CIDR,127.0.0.2/32,DIRECT', 'MATCH,REJECT']\n", ruleDNS, directDNS))
	dialer, err := proxy.SOCKS5("tcp", fmt.Sprintf("127.0.0.1:%d", e.port), nil, &net.Dialer{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	original := fmt.Sprintf("%s:%d", host, echo.Port)
	conn, err := dialer.(proxy.ContextDialer).DialContext(ctx, "tcp", original)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	assertEcho(t, conn, "domain target")

	read := func(tab string) ConnectionRecord {
		t.Helper()
		payload, _ := json.Marshal(connectionQuery{Tab: tab, Sort: "time", Search: "CONNECTION.EXAMPLE.INVALID " + echo.String()})
		reply, err := e.invoke("core.connectionPage", string(payload))
		if err != nil {
			t.Fatal(err)
		}
		page := reply.(connectionPage)
		if len(page.Rows) != 1 || page.Rows[0].Destination != original || page.Rows[0].DestinationHost != host || page.Rows[0].DestinationAddress != echo.String() {
			t.Fatalf("域名与实际目标地址应同时保留并可筛选（%s）：%+v", tab, page)
		}
		return page.Rows[0]
	}
	active := read("active")
	if tracked := statistic.DefaultManager.Get(active.ID); tracked == nil || tracked.Info().Metadata.DstIP.String() != "127.0.0.2" {
		t.Fatal("测试所用的规则 DNS 必须与实际 TCP 对端不同")
	}
	payload, _ := json.Marshal(map[string]string{"id": active.ID, "instanceId": e.instanceID})
	if _, err := e.invoke("core.closeConnection", string(payload)); err != nil {
		t.Fatal(err)
	}
	if closed := read("closed"); closed.ID != active.ID {
		t.Fatalf("已关闭连接应保留活动连接的目标信息：%+v", closed)
	}

	// 经由 Mihomo 的 DNS Service 分配真实映射，再用 SOCKS5 仅传入该 IP。
	fake := allocatedRecordTestFakeIP(t, host)
	mapped, err := dialer.(proxy.ContextDialer).DialContext(ctx, "tcp", netip.AddrPortFrom(fake, uint16(echo.Port)).String())
	if err != nil {
		t.Fatal(err)
	}
	defer mapped.Close()
	assertEcho(t, mapped, "ip-only request with a dns mapping")
	restored := read("active")
	if tracked := statistic.DefaultManager.Get(restored.ID); tracked == nil || tracked.Info().Metadata.DNSMode != C.DNSFakeIP {
		t.Fatal("只传入已分配的映射地址时，连接域名应由 Mihomo 恢复")
	}
}

func TestConnectionPageShowsSniffedDomainForNumericSocksTarget(t *testing.T) {
	const host = "sniffed.connection.invalid"
	echo := startEcho(t)
	config := fmt.Sprintf("rules: ['DOMAIN,%s,DIRECT', 'MATCH,REJECT']\n", host)
	e := featureEngine(t, config)
	override := fmt.Sprintf("sniffer:\n  enable: true\n  parse-pure-ip: true\n  override-destination: false\n  sniff:\n    HTTP:\n      ports: ['%d']\n", echo.Port)
	start := featureCall(t, e, "core.start", StartOptions{Config: config, Revision: "sniffing", CustomOverride: override, ConfirmReconnect: true})
	if !start.OK {
		t.Fatalf("启用配置中的 HTTP 嗅探失败：%+v", start.Error)
	}
	// SOCKS5 只发送真实 IP，由 Mihomo 从同一个连接的请求头识别域名。
	conn := connectSocks(t, echo, e.port)
	defer conn.Close()
	assertEcho(t, conn, "GET / HTTP/1.1\r\nHost: "+host+"\r\n\r\n")
	payload, _ := json.Marshal(connectionQuery{Tab: "active", Sort: "time", Search: host + " " + echo.String()})
	reply, err := e.invoke("core.connectionPage", string(payload))
	if err != nil {
		t.Fatal(err)
	}
	page := reply.(connectionPage)
	if len(page.Rows) != 1 {
		t.Fatalf("应能按同一连接的域名和原目标 IP 筛选：%+v", page)
	}
	row := page.Rows[0]
	tracked := statistic.DefaultManager.Get(row.ID)
	if tracked == nil || tracked.Info().Metadata.Host != "" || tracked.Info().Metadata.SniffHost != host {
		t.Fatal("测试必须从实际 HTTP 请求嗅探域名，入口仍为 IP")
	}
	if row.Destination != echo.String() || row.DestinationHost != host || row.DestinationAddress != echo.String() {
		t.Fatalf("应同时保留嗅探到的域名与原目标 IP：%+v", row)
	}
}

func TestConnectionPageCanMatchProxyChainWithoutDestinationHost(t *testing.T) {
	e := NewEngine()
	info := &statistic.TrackerInfo{
		Metadata: &C.Metadata{NetWork: C.TCP, DstIP: netip.MustParseAddr("192.0.2.8"), DstPort: 443},
		Start:    time.Now(),
		Chain:    C.Chain{"节点 04", "DemoGroup"},
	}
	info.UUID[15] = 1
	e.recentRequests.observe(info)
	payload, _ := json.Marshal(connectionQuery{Tab: "closed", Sort: "time", Search: "demogroup"})
	page, err := e.connectionPageLocked(string(payload))
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Rows) != 1 {
		t.Fatalf("策略组名称仍应可筛选连接：%+v", page)
	}
	row := page.Rows[0]
	if row.Chain != "DemoGroup[节点 04]" || row.Outbound != "节点 04" || row.DestinationHost != "" || row.DestinationAddress != "192.0.2.8:443" {
		t.Fatalf("策略组匹配必须保留纯 IP 目标：%+v", row)
	}
}

func TestConnectionRecordKeepsProxyPeerSeparateFromTarget(t *testing.T) {
	info := &statistic.TrackerInfo{
		Metadata: &C.Metadata{NetWork: C.TCP, Host: "original.example", SniffHost: "observed.example", DstPort: 443, RemoteDst: "192.0.2.10"},
		Chain:    C.Chain{"DIRECT", "Remote"}, ProviderChain: C.Chain{"", ""},
	}
	if row := connectionRecord(info); row.DestinationHost != "original.example" || row.DestinationAddress != "" {
		t.Fatalf("保留原域名，空名称供应商的同名节点对端不能当作目标：%+v", row)
	}
	info.Metadata.Host = ""
	info.Metadata.DstIP = netip.MustParseAddr("2001:db8::1")
	if row := connectionRecord(info); row.DestinationHost != "observed.example" || row.DestinationAddress != "[2001:db8::1]:443" {
		t.Fatalf("保留当前连接嗅探的域名，IPv6 地址需要带端口和方括号：%+v", row)
	}
	info.Metadata.Host = "192.0.2.2"
	info.Metadata.DstIP = netip.Addr{}
	if row := connectionRecord(info); row.DestinationHost != "observed.example" || row.DestinationAddress != "192.0.2.2:443" {
		t.Fatalf("数值形式的原目标地址不能遮住嗅探到的域名：%+v", row)
	}
	info.Metadata.Host = ""
	if row := connectionRecord(info); row.DestinationHost != "observed.example" || row.Destination != "observed.example:443" || row.DestinationAddress != "" {
		t.Fatalf("仅知道域名时仍应展示其端口：%+v", row)
	}
	info.Metadata.DstIP = netip.MustParseAddr("2001:db8::1")
	info.Metadata.SniffHost = ""
	if row := connectionRecord(info); row.DestinationHost != "" || row.DestinationAddress != row.Destination {
		t.Fatalf("纯 IP 连接只保留原地址：%+v", row)
	}
}
