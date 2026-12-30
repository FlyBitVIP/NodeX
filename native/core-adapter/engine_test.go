package coreadapter

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

func TestIsolatedValidationProcess(t *testing.T) {
	if os.Getenv("NODEX_VALIDATE_HELPER") != "1" {
		return
	}
	data, _ := io.ReadAll(os.Stdin)
	fmt.Println(ValidateStandalone(os.Getenv("NODEX_VALIDATE_DIRECTORY"), data))
	os.Exit(0)
}

func TestRealForwardingSurvivesRejectedConfigSelectionAndMode(t *testing.T) {
	portProbe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	privatePort := portProbe.Addr().(*net.TCPAddr).Port
	portProbe.Close()
	echo := startEcho(t)
	upstreamA, acceptedA := startSocksUpstream(t)
	upstreamB, acceptedB := startSocksUpstream(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer health.Close()
	config := fmt.Sprintf(`proxies:
  - {name: A, type: socks5, server: 127.0.0.1, port: %d}
  - {name: B, type: socks5, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: Proxy, type: select, proxies: [A, B, Balance]}
  - {name: Balance, type: load-balance, strategy: round-robin, url: '%s', proxies: [A, B]}
rules:
  - MATCH,Proxy
`, upstreamA.Port, upstreamB.Port, health.URL)
	e := NewEngine()
	e.port = privatePort
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	e.settings.DNS = map[string]any{"listen": "127.0.0.1:0"}
	e.SetValidator(func(data []byte) error {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestIsolatedValidationProcess$")
		cmd.Env = append(os.Environ(), "NODEX_VALIDATE_HELPER=1", "NODEX_VALIDATE_DIRECTORY="+t.TempDir())
		cmd.Stdin = bytes.NewReader(data)
		buf, err := cmd.Output()
		if err != nil {
			return err
		}
		var reply Reply
		if err := json.Unmarshal(buf, &reply); err != nil {
			return err
		}
		if !reply.OK {
			return reply.Error
		}
		return nil
	})
	call := func(method string, payload any, wantOK bool) Reply {
		t.Helper()
		buf, _ := json.Marshal(payload)
		var reply Reply
		if err := json.Unmarshal([]byte(e.Invoke(method, string(buf))), &reply); err != nil {
			t.Fatal(err)
		}
		if reply.OK != wantOK {
			t.Fatalf("%s 返回不符合预期：%s", method, e.Invoke("diagnostics.get", "{}")+fmt.Sprintf(" %+v", reply.Error))
		}
		return reply
	}
	call("core.start", StartOptions{Config: config, Revision: "first", Mode: "rule"}, true)
	t.Cleanup(func() { e.Invoke("core.stop", "{}") })
	connection := connectSocks(t, echo, e.port)
	defer connection.Close()
	reconnect := func() {
		t.Helper()
		assertModeConnectionClosed(t, connection)
		next := connectSocks(t, echo, e.port)
		t.Cleanup(func() { _ = next.Close() })
		connection = next
	}
	exchange := func(text string) {
		t.Helper()
		connection.SetDeadline(time.Now().Add(5 * time.Second))
		if _, err := connection.Write([]byte(text)); err != nil {
			t.Fatal(err)
		}
		got := make([]byte, len(text))
		if _, err := io.ReadFull(connection, got); err != nil || string(got) != text {
			t.Fatalf("已有连接中断：%q %v", got, err)
		}
	}
	exchange("before-validation")
	if acceptedA.Load() < 1 {
		t.Fatal("真实 TCP 没有经过所选 A 节点")
	}
	call("core.validate", StartOptions{Config: "proxies: [{name: Broken, type: socks5}]", Mode: "global"}, false)
	exchange("after-invalid-candidate")
	if e.mode != "rule" || e.generation != 1 {
		t.Fatal("失败候选改变活动模式或运行代次")
	}
	activeConfig, generation := e.current, e.generation
	selected := call("core.select", map[string]any{
		"group": "Proxy", "name": "B", "expectedRevision": "first", "selectionOnly": true,
	}, true)
	selection, ok := selected.Data.(map[string]any)
	if !ok || len(selection) != 5 || selection["group"] != "Proxy" || selection["now"] != "B" ||
		selection["revision"] != "first" || selection["instanceId"] != e.instanceID || selection["generation"] != float64(generation) {
		t.Fatalf("节点切换应只返回精简确认和实际出口：%+v", selected.Data)
	}
	if e.current != activeConfig || e.generation != generation {
		t.Fatal("热切换节点重新加载了内核")
	}
	stale := call("core.select", map[string]any{
		"group": "Proxy", "name": "A", "expectedRevision": "previous", "selectionOnly": true,
	}, false)
	if stale.Error == nil || stale.Error.Code != "PROFILE_CHANGED" || currentSelections()["Proxy"] != "B" {
		t.Fatalf("上一份配置的延迟请求改变了当前出口：%+v", stale)
	}
	reconnect()
	exchange("new-node")
	if acceptedB.Load() == 0 {
		t.Fatal("新连接没有使用 B 节点")
	}
	call("core.mode", map[string]string{"mode": "direct"}, true)
	reconnect()
	exchange("after-mode-change")
	call("core.start", StartOptions{Config: config, Revision: "first-metadata", Mode: "direct"}, true)
	if e.generation != 1 {
		t.Fatal("模式热切换后重复启动错误地重建了内核")
	}
	if e.revision != "first-metadata" {
		t.Fatal("相同配置没有同步新的版本元数据")
	}
	exchange("after-idempotent-start")
	call("core.mode", map[string]string{"mode": "rule"}, true)
	call("core.select", map[string]string{"group": "Proxy", "name": "A"}, true)
	reconnect()
	exchange("before-new-rules")
	newRules := "rules: ['IP-CIDR,127.0.0.1/32,B,no-resolve', 'MATCH,Proxy']"
	firstGeneration := e.generation
	call("core.start", StartOptions{Config: config, CustomOverride: newRules, Revision: "new-rules", RefreshRevision: "first-metadata"}, true)
	exchange("old-stream-after-new-rules")
	beforeNewRule := acceptedB.Load()
	newRouted := connectSocks(t, echo, e.port)
	assertEcho(t, newRouted, "new-stream-matches-new-rule")
	newRouted.Close()
	if e.generation != firstGeneration || e.revision != "new-rules" || acceptedB.Load() <= beforeNewRule {
		t.Fatal("动态更新规则没有保留旧内核并让新连接匹配新规则")
	}
	badRules := strings.Replace(newRules, ",B,", ",absent,", 1)
	call("core.start", StartOptions{Config: config, CustomOverride: badRules, Revision: "invalid", RefreshRevision: "new-rules"}, false)
	call("core.start", StartOptions{Config: config, Revision: "late", ConfirmReconnect: true, RefreshRevision: "stale"}, false)
	exchange("after-rejected-rule-refresh")
	if e.generation != firstGeneration || e.revision != "new-rules" {
		t.Fatal("无效或过期更新不应改变运行配置")
	}
	call("core.start", StartOptions{Config: config, Revision: "restored-rules", ConfirmReconnect: true, RefreshRevision: "new-rules"}, true)
	call("core.mode", map[string]string{"mode": "direct"}, true)
	reconnect()
	exchange("before-rejected-restart")
	call("core.start", StartOptions{Config: config + "\nipv6: true\n", Revision: "changed", Mode: "direct"}, false)
	exchange("after-rejected-restart")
	call("core.mode", map[string]string{"mode": "rule"}, true)
	call("core.select", map[string]string{"group": "Proxy", "name": "Balance"}, true)
	reconnect()
	exchange("before-load-balancing")
	beforeA, beforeB := acceptedA.Load(), acceptedB.Load()
	for i := 0; i < 4; i++ {
		c := connectSocks(t, echo, e.port)
		assertEcho(t, c, "balance")
		c.Close()
	}
	if acceptedA.Load() <= beforeA || acceptedB.Load() <= beforeB {
		t.Fatal("轮询负载均衡没有访问两个上游")
	}
	exchange("after-load-balancing")
	probeContext, cancelProbe := context.WithTimeout(context.Background(), 2*time.Second)
	serviceResults := probeServices(probeContext, e.port, []serviceTarget{{"local", health.URL}})
	cancelProbe()
	if serviceResults[0].Status != "ok" || serviceResults[0].Delay == nil || e.generation != 1 || e.mode != "rule" {
		t.Fatalf("真实本核心HTTP探测失败或改写了运行状态：%+v", serviceResults)
	}
	exchange("after-connectivity-probe")
	snapReply := call("core.snapshot", map[string]any{}, true)
	buf, _ := json.Marshal(snapReply.Data)
	var snap Snapshot
	if err := json.Unmarshal(buf, &snap); err != nil {
		t.Fatal(err)
	}
	if snap.State != "running" || snap.Generation != 1 || snap.UploadTotal == 0 || snap.DownloadTotal == 0 || len(snap.Nodes) != 2 || len(snap.Groups) < 2 || len(snap.Connections) == 0 {
		t.Fatalf("真实状态或统计不完整：%+v", snap)
	}
}

func assertEcho(t *testing.T, c net.Conn, value string) {
	t.Helper()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write([]byte(value)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, len(value))
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != value {
		t.Fatalf("真实转发往返失败：%q %v", buf, err)
	}
}

// 回环客户端可能先收到回显，内核转发协程随后才更新字节计数。
// 比较探测前后的全局统计前，先确认这条新连接的首包已完整计入两个方向。
func assertFirstEchoAccounted(t *testing.T, c net.Conn, value string) {
	t.Helper()
	assertEcho(t, c, value)
	port := uint16(c.LocalAddr().(*net.TCPAddr).Port)
	size := int64(len(value))
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		accounted := false
		statistic.DefaultManager.Range(func(flow statistic.Tracker) bool {
			info := flow.Info()
			accounted = info.Metadata.SrcPort == port && info.Metadata.NetWork == C.TCP &&
				info.UploadTotal.Load() >= size && info.DownloadTotal.Load() >= size
			return !accounted
		})
		if accounted {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("源端口 %d 的首包未在两个方向计满 %d 字节", port, size)
}

func startEcho(t *testing.T) *net.TCPAddr {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return listener.Addr().(*net.TCPAddr)
}

func startSocksUpstream(t *testing.T) (*net.TCPAddr, *atomic.Int32) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	count := &atomic.Int32{}
	go func() {
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer client.Close()
				reader := bufio.NewReader(client)
				header := make([]byte, 2)
				if _, err := io.ReadFull(reader, header); err != nil {
					return
				}
				methods := make([]byte, int(header[1]))
				if _, err := io.ReadFull(reader, methods); err != nil {
					return
				}
				client.Write([]byte{5, 0})
				request := make([]byte, 4)
				if _, err := io.ReadFull(reader, request); err != nil {
					return
				}
				if request[1] != 1 {
					return
				}
				var host string
				switch request[3] {
				case 1:
					b := make([]byte, 4)
					if _, err := io.ReadFull(reader, b); err != nil {
						return
					}
					host = net.IP(b).String()
				case 3:
					n, err := reader.ReadByte()
					if err != nil {
						return
					}
					b := make([]byte, int(n))
					if _, err := io.ReadFull(reader, b); err != nil {
						return
					}
					host = string(b)
				default:
					return
				}
				port := make([]byte, 2)
				if _, err := io.ReadFull(reader, port); err != nil {
					return
				}
				remote, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(int(binary.BigEndian.Uint16(port)))), 3*time.Second)
				if err != nil {
					return
				}
				defer remote.Close()
				count.Add(1)
				client.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0})
				go io.Copy(remote, reader)
				io.Copy(client, remote)
			}()
		}
	}()
	return listener.Addr().(*net.TCPAddr), count
}

func connectSocks(t *testing.T, target *net.TCPAddr, port int) net.Conn {
	t.Helper()
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	conn.Write([]byte{5, 1, 0})
	reply := make([]byte, 2)
	if _, err := io.ReadFull(conn, reply); err != nil || !bytes.Equal(reply, []byte{5, 0}) {
		conn.Close()
		t.Fatalf("SOCKS 握手失败：%v %v", reply, err)
	}
	request := []byte{5, 1, 0, 1, 127, 0, 0, 1, byte(target.Port >> 8), byte(target.Port)}
	conn.Write(request)
	response := make([]byte, 10)
	if _, err := io.ReadFull(conn, response); err != nil || response[1] != 0 {
		conn.Close()
		t.Fatalf("SOCKS 建连失败：%v %v", response, err)
	}
	conn.SetDeadline(time.Time{})
	return conn
}
