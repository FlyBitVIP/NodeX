//go:build linux && !android

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	core "nodex/core-adapter"
)

func TestLinuxDesktopDirectorySingleOwner(t *testing.T) {
	path := filepath.Join(t.TempDir(), "core")
	release, err := lockLinuxDesktopDir(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockLinuxDesktopDir(path); err == nil {
		t.Fatal("同一数据目录被两个桌面内核占用")
	}
	release()
	release, err = lockLinuxDesktopDir(path)
	if err != nil {
		t.Fatal(err)
	}
	release()
	if err := os.Chmod(path, 0750); err != nil {
		t.Fatal(err)
	}
	if _, err := lockLinuxDesktopDir(path); err == nil {
		t.Fatal("桌面锁接受了其他用户可读目录")
	}
}

func TestLinuxDesktopKeepsSnapshotsIndependentAndSerializesMutations(t *testing.T) {
	const probes = 12
	input, send := io.Pipe()
	defer input.Close()
	defer send.Close()
	output, write := io.Pipe()
	defer output.Close()
	defer write.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	entered := make(chan string, probes+3)
	unblock := make(chan struct{})
	invoke := func(method, _ string) string {
		entered <- method
		if method == "core.delay" || method == "core.previewDelay" || method == "core.start" {
			select {
			case <-unblock:
			case <-ctx.Done():
			}
		}
		return `{"ok":true,"data":{}}`
	}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		<-serveLinuxDesktopStdio(ctx, input, write, invoke)
	}()
	replies := make(chan response, probes+3)
	go func() {
		decoder := json.NewDecoder(output)
		for {
			var reply response
			if decoder.Decode(&reply) != nil {
				return
			}
			replies <- reply
		}
	}()

	request := func(id int, method string) {
		t.Helper()
		if _, err := fmt.Fprintf(send, "{\"id\":%d,\"method\":%q}\n", id, method); err != nil {
			t.Fatal(err)
		}
	}
	checkEntry := func(expected string) {
		t.Helper()
		select {
		case method := <-entered:
			if method != expected {
				t.Fatalf("调用顺序错误，收到 %s，期望 %s", method, expected)
			}
		case <-ctx.Done():
			t.Fatalf("等待 %s 超时", expected)
		}
	}
	// 全部测速保持进行中，在超过旧线程数的同时快照和生命周期仍需可靠响应。
	for batch, method := range []string{"core.delay", "core.previewDelay"} {
		for index := range probes / 2 {
			request(10+batch*probes/2+index, method)
			checkEntry(method)
		}
	}
	request(2, "core.snapshot")
	checkEntry("core.snapshot")
	select {
	case reply := <-replies:
		if string(reply.ID) != "2" || !reply.OK {
			t.Fatalf("快照无法越过耗时探测：%+v", reply)
		}
	case <-ctx.Done():
		t.Fatal("等待快照超时")
	}
	request(3, "core.start")
	checkEntry("core.start")
	// 退出状态记录是只读请求，使用与实时快照相同的通道。
	request(4, "core.desktopResume")
	checkEntry("core.desktopResume")
	select {
	case reply := <-replies:
		if string(reply.ID) != "4" || !reply.OK {
			t.Fatalf("上次退出状态读取失败：%+v", reply)
		}
	case <-ctx.Done():
		t.Fatal("等待上次退出状态超时")
	}
	request(5, "core.stop")
	select {
	case method := <-entered:
		t.Fatalf("第一个生命周期变更尚未完成，看到 %s", method)
	case <-time.After(30 * time.Millisecond):
	}
	close(unblock)
	checkEntry("core.stop")
	_ = send.Close()
	select {
	case <-finished:
	case <-ctx.Done():
		t.Fatal("收到 EOF 后桌面生命周期队列未关闭")
	}
}

func TestLinuxDesktopFrameOversizeIsolated(t *testing.T) {
	// 模拟只有 3 MiB 的纯文本，JSON 中每个 & 会扩展为 6 字节转义序列。
	data := []byte(`"` + strings.Repeat("&", 3<<20) + `"`)
	large := linuxDesktopFrame(response{ID: json.RawMessage("17"), OK: true, Data: data})
	normal := linuxDesktopFrame(response{ID: json.RawMessage("18"), OK: true, Data: json.RawMessage(`{"alive":true}`)})
	if len(large) >= 1024 || large[len(large)-1] != '\n' {
		t.Fatalf("超长响应没有转换为单帧错误：%d", len(large))
	}
	decoder := json.NewDecoder(bytes.NewReader(append(large, normal...)))
	var first, next response
	if err := decoder.Decode(&first); err != nil || first.OK || string(first.ID) != "17" || first.Error == nil || first.Error.Code != "RESPONSE_TOO_LARGE" {
		t.Fatalf("超长响应没有只拒绝原请求：%+v %v", first, err)
	}
	if err := decoder.Decode(&next); err != nil || !next.OK || string(next.ID) != "18" {
		t.Fatalf("下一帧损坏：%+v %v", next, err)
	}
}

// 首次退出状态写入失败后，同一进程可重试。
// 只有退出成功的响应才包含 stopped=true。
func TestLinuxDesktopShutdownHandshakeRetries(t *testing.T) {
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
	t.Setenv("XDG_CURRENT_DESKTOP", "")
	dir := t.TempDir()
	e := core.NewEngine()
	if err := e.Initialize(dir); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "desktop-network.json")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	input, send := io.Pipe()
	output, write := io.Pipe()
	defer input.Close()
	defer send.Close()
	defer output.Close()
	defer write.Close()
	defer context.AfterFunc(ctx, func() {
		_ = send.Close()
		_ = write.Close()
	})()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		<-serveLinuxDesktopStdio(ctx, input, write, e.Invoke)
	}()
	decoder := json.NewDecoder(output)
	call := func(id int) response {
		t.Helper()
		if _, err := fmt.Fprintf(send, "{\"id\":%d,\"method\":\"core.desktopExit\",\"payload\":{}}\n", id); err != nil {
			t.Fatal(err)
		}
		var reply response
		if err := decoder.Decode(&reply); err != nil || string(reply.ID) != fmt.Sprint(id) {
			t.Fatalf("退出握手异常：%+v %v", reply, err)
		}
		return reply
	}
	if reply := call(1); reply.OK || reply.Error == nil || reply.Error.Code != "DESKTOP_EXIT_FAILED" {
		t.Fatalf("本地持久化失败时误报成功：%+v", reply)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int{2, 3} {
		if reply := call(id); !reply.OK || string(reply.Data) != `{"stopped":true}` {
			t.Fatalf("退出握手重试异常：%+v", reply)
		}
	}
	_ = send.Close()
	select {
	case <-finished:
	case <-ctx.Done():
		t.Fatal("成功确认后未能正常结束")
	}
}
