package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	core "nodex/core-adapter"
)

type request struct {
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Payload json.RawMessage `json:"payload"`
}
type response struct {
	ID    json.RawMessage `json:"id"`
	OK    bool            `json:"ok"`
	Data  json.RawMessage `json:"data,omitempty"`
	Error *core.APIError  `json:"error,omitempty"`
}

func main() {
	userData, _ := os.UserConfigDir()
	dataDir := flag.String("data-dir", filepath.Join(userData, "nodex", "core"), "应用私有数据目录")
	validate := flag.Bool("validate", false, "隔离候选校验子进程")
	stdio := flag.Bool("stdio", false, "仅供集成测试的逐行 JSON 通道")
	desktopStdio := flag.Bool("desktop-stdio", false, "Linux 桌面宿主的私有输入输出通道")
	shutdown := flag.Bool("shutdown", false, "仅连接本用户现有核心，安全停止并退出")
	enableTun := flag.Bool("enable-tun", false, "已获授权的新宿主接管原核心并开启虚拟网卡")
	ownerSID := flag.String("owner-sid", "", "发起提升权限的原用户身份")
	readyEvent := flag.String("ready-event", "", "提升权限的私有握手事件")
	flag.Parse()
	if *desktopStdio {
		if *enableTun || *shutdown || *validate || *stdio {
			fmt.Fprintln(os.Stderr, "桌面通道不能与其他运行模式混用")
			os.Exit(1)
		}
		if err := runLinuxDesktopStdio(*dataDir); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	var notifyReady func() error
	var ensureWorking func() error
	if *enableTun {
		if *shutdown || *validate || *stdio {
			fmt.Fprintln(os.Stderr, "提升权限命令不能与其他运行模式混用")
			os.Exit(1)
		}
		var closeEvent func()
		var err error
		notifyReady, ensureWorking, closeEvent, err = openElevationReady(*ownerSID, *readyEvent)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		defer closeEvent()
	}
	if *shutdown {
		if err := shutdownExistingHost(*dataDir); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if *validate {
		data, err := io.ReadAll(io.LimitReader(os.Stdin, core.MaxConfigBytes+1))
		if err != nil || len(data) > core.MaxConfigBytes {
			fmt.Println(`{"ok":false,"error":{"code":"INVALID_CONFIG","message":"候选读取失败或过大","retryable":false}}`)
			return
		}
		fmt.Println(core.ValidateStandalone(*dataDir, data))
		return
	}
	engine := core.DefaultEngine()
	if err := engine.Initialize(*dataDir); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	engine.SetValidator(isolatedValidator(*dataDir))
	if *stdio {
		serve(os.Stdin, os.Stdout, engine)
		return
	}
	var ln net.Listener
	var err error
	if *enableTun {
		ln, err = runTunUpgrade(tunUpgradeActions{
			check:          func() error { return validateElevationIdentity(*ownerSID, *readyEvent) },
			export:         func() (core.RuntimeHandoff, error) { return exportExistingHost(*dataDir) },
			validate:       engine.ValidateHandoff,
			beforeShutdown: ensureWorking,
			shutdown:       func() error { return shutdownExistingHost(*dataDir) },
			listen:         func() (net.Listener, error) { return listenLocal(*dataDir) },
			recoverProxy:   engine.RecoverSystemProxy,
			restore:        func(value core.RuntimeHandoff) error { _, err := engine.RestoreValidatedHandoff(value); return err },
			stopPartial: func() error {
				var reply core.Reply
				if err := json.Unmarshal([]byte(engine.Invoke("core.stop", "{}")), &reply); err != nil {
					return err
				}
				if !reply.OK {
					return reply.Error
				}
				return nil
			},
			report: engine.RecordHostFailure, ready: notifyReady,
		})
	} else {
		ln, err = listenLocal(*dataDir)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer ln.Close()
	if !*enableTun {
		if err := engine.RecoverSystemProxy(); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() { <-signals; _ = engine.Invoke("core.stop", "{}"); _ = ln.Close() }()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			fmt.Fprintln(os.Stderr, "本地 IPC 接收失败：", err)
			continue
		}
		go func() { defer conn.Close(); serve(conn, conn, engine, func() { _ = ln.Close() }) }()
	}
}

func serve(input io.Reader, output io.Writer, engine *core.Engine, shutdown ...func()) {
	scanner := bufio.NewScanner(input)
	// 每个 Windows 请求使用独立管道。短请求使用 Scanner 默认缓冲区，
	// 大配置按需扩容至帧上限。
	scanner.Buffer(nil, 16<<20)
	encoder := json.NewEncoder(output)
	for scanner.Scan() {
		var req request
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			if encoder.Encode(response{OK: false, Error: &core.APIError{Code: "INVALID_REQUEST", Message: "IPC 请求不是合法 JSON"}}) != nil {
				return
			}
			continue
		}
		if len(req.Payload) == 0 {
			req.Payload = json.RawMessage("{}")
		}
		var reply response
		method := req.Method
		if method == "host.exportState" || method == "host.restoreState" {
			if len(shutdown) == 0 {
				_ = encoder.Encode(response{ID: req.ID, OK: false, Error: &core.APIError{Code: "HOST_METHOD_UNAVAILABLE", Message: "此通道不允许宿主交接命令"}})
				continue
			}
			var value any
			var err error
			if method == "host.exportState" {
				value, err = engine.ExportHandoff()
			} else {
				var transfer core.RuntimeHandoff
				err = json.Unmarshal(req.Payload, &transfer)
				if err == nil {
					value, err = engine.RestoreHandoff(transfer)
				}
			}
			if json.Unmarshal([]byte(core.HostReply(value, err)), &reply) != nil {
				return
			}
			reply.ID = req.ID
			if encoder.Encode(reply) != nil {
				return
			}
			continue
		}
		desktopExit := method == "core.desktopExit"
		if method == "host.shutdown" || desktopExit {
			if len(shutdown) == 0 {
				if encoder.Encode(response{ID: req.ID, OK: false, Error: &core.APIError{Code: "HOST_METHOD_UNAVAILABLE", Message: "此通道不允许宿主退出命令"}}) != nil {
					return
				}
				continue
			}
			if !desktopExit {
				method = "core.stop"
			}
		}
		if err := json.Unmarshal([]byte(engine.Invoke(method, string(req.Payload))), &reply); err != nil {
			return
		}
		reply.ID = req.ID
		closing := (req.Method == "host.shutdown" || desktopExit) && reply.OK
		if closing {
			reply.Data, _ = json.Marshal(map[string]any{"pid": os.Getpid(), "stopped": true})
		}
		if err := encoder.Encode(reply); err != nil {
			// 已提交桌面退出时，即使界面未收到回包，也不能留下不再接受启动的旧内核。
			if desktopExit && closing {
				shutdown[0]()
			}
			return
		}
		if closing {
			if pipe, ok := output.(interface{ Flush() error }); ok {
				_ = pipe.Flush()
			}
			shutdown[0]()
			return
		}
	}
}

func shutdownExistingHost(dataDir string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := dialLocal(ctx, dataDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("连接现有核心失败：%w", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if err := json.NewEncoder(conn).Encode(request{ID: json.RawMessage(`"shutdown"`), Method: "host.shutdown", Payload: json.RawMessage(`{}`)}); err != nil {
		return err
	}
	var reply response
	if err := json.NewDecoder(conn).Decode(&reply); err != nil {
		return fmt.Errorf("等待核心安全退出响应失败：%w", err)
	}
	if !reply.OK {
		if reply.Error != nil {
			return reply.Error
		}
		return fmt.Errorf("核心拒绝安全退出")
	}
	var host struct {
		PID uint32 `json:"pid"`
	}
	if err := json.Unmarshal(reply.Data, &host); err != nil || host.PID == 0 {
		return fmt.Errorf("核心退出响应缺少有效进程身份")
	}
	return waitForHostExit(ctx, host.PID)
}

func isolatedValidator(dataDir string) func([]byte) error {
	return func(data []byte) error {
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		candidateDir, err := os.MkdirTemp(dataDir, "validate-")
		if err != nil {
			return &core.APIError{Code: "STORAGE_ERROR", Message: "无法创建隔离校验目录", Retryable: true}
		}
		// 目录由 MkdirTemp 在确定的私有根下创建，只删除本次临时目录。
		defer os.RemoveAll(candidateDir)
		releaseGeo, prepareErr := core.PinValidationGeoFiles(dataDir, candidateDir)
		defer releaseGeo()
		if prepareErr != nil {
			// 更新或清理期间无法保证目录只读时，使用独立的空目录。
			candidateDir, err = os.MkdirTemp(candidateDir, "empty-")
			if err != nil {
				return &core.APIError{Code: "STORAGE_ERROR", Message: "无法创建隔离校验目录", Retryable: true}
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, exe, "--validate", "--data-dir", candidateDir)
		cmd.Stdin = strings.NewReader(string(data))
		configureChild(cmd)
		buf, err := cmd.Output()
		if ctx.Err() != nil {
			return &core.APIError{Code: "VALIDATION_TIMEOUT", Message: "隔离配置校验超时，当前连接保持运行", Retryable: true}
		}
		if err != nil {
			return &core.APIError{Code: "VALIDATION_FAILED", Message: "隔离配置校验进程失败", Retryable: true}
		}
		var reply core.Reply
		if err := json.Unmarshal(buf, &reply); err != nil {
			return &core.APIError{Code: "VALIDATION_FAILED", Message: "隔离校验返回了无效结果", Retryable: true}
		}
		if !reply.OK {
			if reply.Error != nil {
				return reply.Error
			}
			return &core.APIError{Code: "INVALID_CONFIG", Message: "候选配置无效"}
		}
		return nil
	}
}
