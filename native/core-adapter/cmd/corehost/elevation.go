package main

import (
	"context"
	"encoding/json"
	core "nodex/core-adapter"
	"fmt"
	"net"
	"sync/atomic"
	"time"
)

type tunUpgradeActions struct {
	check          func() error
	export         func() (core.RuntimeHandoff, error)
	validate       func(core.RuntimeHandoff) error
	beforeShutdown func() error
	shutdown       func() error
	listen         func() (net.Listener, error)
	recoverProxy   func() error
	restore        func(core.RuntimeHandoff) error
	stopPartial    func() error
	report         func(error)
	ready          func() error
}

type elevationLatch struct{ state atomic.Uint32 }

const (
	elevationWorking uint32 = iota
	elevationReady
	elevationAborted
)

func (l *elevationLatch) abort() bool {
	return l.state.CompareAndSwap(elevationWorking, elevationAborted)
}
func (l *elevationLatch) working() error {
	if l.state.Load() != elevationWorking {
		return fmt.Errorf("提升权限交接已取消")
	}
	return nil
}
func (l *elevationLatch) ready(notify func() error) error {
	if !l.state.CompareAndSwap(elevationWorking, elevationReady) {
		return fmt.Errorf("提升权限交接已取消，未发送就绪通知")
	}
	return notify()
}

// 权限与完整校验均通过后才停止旧宿主，凭据仅经本用户 IPC/内存传递。
func runTunUpgrade(actions tunUpgradeActions) (net.Listener, error) {
	if err := actions.check(); err != nil {
		return nil, err
	}
	original, err := actions.export()
	if err != nil {
		return nil, err
	}
	if err := actions.validate(original); err != nil {
		return nil, fmt.Errorf("虚拟网卡交接预校验失败，旧连接保持运行：%w", err)
	}
	if actions.beforeShutdown != nil {
		if err := actions.beforeShutdown(); err != nil {
			return nil, err
		}
	}
	if err := actions.shutdown(); err != nil {
		return nil, err
	}
	ln, err := actions.listen()
	if err != nil {
		return nil, fmt.Errorf("接管本用户核心通道失败：%w", err)
	}
	if err := actions.recoverProxy(); err != nil {
		actions.report(err)
	} else {
		withTun := original
		enabled := true
		withTun.Start.Tun = &enabled
		if err := actions.restore(withTun); err != nil {
			failure := fmt.Errorf("虚拟网卡启动失败：%w", err)
			if cleanupErr := actions.stopPartial(); cleanupErr != nil {
				failure = fmt.Errorf("%v；清理未完成：%w", failure, cleanupErr)
			} else {
				disabled := false
				original.Start.Tun = &disabled
				if restoreErr := actions.restore(original); restoreErr != nil {
					failure = fmt.Errorf("%v；原代理恢复失败：%w", failure, restoreErr)
				} else {
					failure = fmt.Errorf("%v；已恢复原代理连接，虚拟网卡未启用", failure)
				}
			}
			actions.report(failure)
		}
	}
	// 已持有 pipe 且完成启动或可诊断回退后再握手；宿主仍须验证 PID 和 snapshot.tun。
	if err := actions.ready(); err != nil {
		_ = actions.stopPartial()
		_ = ln.Close()
		return nil, err
	}
	return ln, nil
}

func exportExistingHost(dataDir string) (core.RuntimeHandoff, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := dialLocal(ctx, dataDir)
	if err != nil {
		return core.RuntimeHandoff{}, fmt.Errorf("读取原核心状态失败：%w", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if err := json.NewEncoder(conn).Encode(request{ID: json.RawMessage(`"elevation"`), Method: "host.exportState", Payload: json.RawMessage(`{}`)}); err != nil {
		return core.RuntimeHandoff{}, err
	}
	var reply response
	if err := json.NewDecoder(conn).Decode(&reply); err != nil {
		return core.RuntimeHandoff{}, err
	}
	if !reply.OK {
		if reply.Error != nil {
			return core.RuntimeHandoff{}, reply.Error
		}
		return core.RuntimeHandoff{}, fmt.Errorf("原核心拒绝导出运行状态")
	}
	var value core.RuntimeHandoff
	if err := json.Unmarshal(reply.Data, &value); err != nil {
		return value, fmt.Errorf("原核心状态格式无效")
	}
	return value, nil
}
