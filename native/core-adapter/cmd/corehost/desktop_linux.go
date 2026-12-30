//go:build linux && !android

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"

	core "nodex/core-adapter"

	"golang.org/x/sys/unix"
)

const linuxDesktopMaxFrame = 16 << 20

// 限制最终的 UTF-8 线格式。订阅原文即使在下载上限内，JSON 转义后仍可能超限。
// 先编码再写入完整帧，超限仅影响对应 ID 的请求，桌面管道保持连接。
func linuxDesktopFrame(reply response) []byte {
	data, err := json.Marshal(reply)
	if err != nil || len(data) > linuxDesktopMaxFrame {
		problem := &core.APIError{Code: "RESPONSE_TOO_LARGE", Message: "内核响应过大，请缩小请求范围后重试"}
		if err != nil {
			problem = &core.APIError{Code: "CORE_RESPONSE", Message: "内核返回了无效响应"}
		}
		data, _ = json.Marshal(response{ID: reply.ID, Error: problem})
	}
	return append(data, '\n')
}

func lockLinuxDesktopDir(dataDir string) (func(), error) {
	if !filepath.IsAbs(dataDir) {
		return nil, errors.New("Linux 桌面内核需要用户私有数据目录的绝对路径")
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(dataDir)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("Linux 桌面内核的数据目录必须是仅当前用户可访问的实体目录")
	}
	var stat unix.Stat_t
	if err := unix.Lstat(dataDir, &stat); err != nil || stat.Uid != uint32(os.Geteuid()) {
		return nil, errors.New("Linux 桌面内核的数据目录必须归当前用户所有")
	}
	fd, err := unix.Open(filepath.Join(dataDir, ".desktop.lock"), unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_RDWR|unix.O_CREAT, 0600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = unix.Close(fd)
		return nil, errors.New("已有 Linux 桌面内核在使用此数据目录")
	}
	return func() { _ = unix.Close(fd) }, nil
}

func runLinuxDesktopStdio(dataDir string) error {
	release, err := lockLinuxDesktopDir(dataDir)
	if err != nil {
		return err
	}
	defer release()
	engine := core.DefaultEngine()
	if err := engine.Initialize(dataDir); err != nil {
		return err
	}
	engine.SetValidator(isolatedValidator(dataDir))
	if err := engine.RecoverSystemProxy(); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, unix.SIGTERM)
	defer cancel()
	done := serveLinuxDesktopStdio(ctx, os.Stdin, os.Stdout, engine.Invoke)
	// 父进程可能已经停止读取。关掉写端再等当前生命周期变更退出，避免待写回复堵住清理。
	_ = os.Stdout.Close()
	<-done
	_ = engine.Invoke("mitm.set", `{"enabled":false}`)
	// 保留退出前的开关状态，再由内核拆除该进程持有的代理和网卡。
	return engine.ShutdownDesktop()
}

func linuxDesktopQueue(method string, quick, network, mutations chan request) chan request {
	switch method {
	case "core.snapshot", "core.desktopResume", "core.connections", "core.connectionPage", "settings.get", "startup.get", "core.diagnosisProgress", "traffic.get", "updates.progress",
		"logs.get", "records.get", "dns.records", "resources.list", "mitm.get", "mitm.records", "diagnostics.get", "core.rules.get", "resources.ruleStatus":
		return quick
	case "core.nodeDiagnosis", "core.egress", "core.services", "core.subscriptionDownload", "dns.query", "core.rules.trace", "core.rules.script", "core.rules.scriptSyntax",
		"resources.update", "resources.prepareRule", "resources.ruleContents", "updates.check", "updates.download", "updates.prepareInstall":
		return network
	default:
		return mutations
	}
}

// 只通过继承管道接收 Electron 主进程请求。生命周期变更按顺序提交，普通测速由客户端调度。
func serveLinuxDesktopStdio(parent context.Context, input io.Reader, output io.Writer, invoke func(string, string) string) <-chan struct{} {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	quick, network, mutations := make(chan request, 8), make(chan request, 24), make(chan request, 8)
	var writeMu sync.Mutex
	write := func(reply response) {
		writeMu.Lock()
		defer writeMu.Unlock()
		if ctx.Err() != nil {
			return
		}
		frame := linuxDesktopFrame(reply)
		if n, err := output.Write(frame); err != nil || n != len(frame) {
			cancel()
		}
	}
	run := func(req request) {
		if ctx.Err() != nil {
			return
		}
		var reply response
		raw := invoke(req.Method, string(req.Payload))
		if err := json.Unmarshal([]byte(raw), &reply); err != nil {
			reply = response{OK: false, Error: &core.APIError{Code: "CORE_RESPONSE", Message: "内核返回了无效响应"}}
		}
		reply.ID = req.ID
		write(reply)
	}
	worker := func(queue chan request) {
		for {
			select {
			case <-ctx.Done():
				return
			case req := <-queue:
				run(req)
			}
		}
	}
	for range 2 {
		go worker(quick)
	}
	for range 10 {
		go worker(network)
	}
	mutationsDone := make(chan struct{})
	go func() {
		defer close(mutationsDone)
		worker(mutations)
	}()

	frames := make(chan request)
	go func() {
		defer close(frames)
		scanner := bufio.NewScanner(input)
		scanner.Buffer(nil, linuxDesktopMaxFrame)
		for scanner.Scan() {
			var req request
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				req = request{}
			}
			select {
			case <-ctx.Done():
				return
			case frames <- req:
			}
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return mutationsDone
		case req, ok := <-frames:
			if !ok {
				return mutationsDone
			}
			if req.Method == "" || len(req.ID) == 0 || len(req.ID) > 96 || strings.HasPrefix(req.Method, "host.") {
				write(response{ID: req.ID, Error: &core.APIError{Code: "INVALID_REQUEST", Message: "桌面内核请求无效"}})
				continue
			}
			if req.Method == "core.delay" || req.Method == "core.previewDelay" {
				go run(req)
				continue
			}
			select {
			case linuxDesktopQueue(req.Method, quick, network, mutations) <- req:
			default:
				write(response{ID: req.ID, Error: &core.APIError{Code: "CORE_BUSY", Message: "本机内核请求过多，请稍后重试", Retryable: true}})
			}
		}
	}
}
