package main

import (
	"errors"
	core "nodex/core-adapter"
	"net"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

type upgradeListener struct{ closed bool }

func (l *upgradeListener) Accept() (net.Conn, error) { return nil, net.ErrClosed }
func (l *upgradeListener) Close() error              { l.closed = true; return nil }
func (l *upgradeListener) Addr() net.Addr            { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }

func upgradeFixture(events *[]string, failAt string) (tunUpgradeActions, *upgradeListener) {
	mark := func(name string) error {
		*events = append(*events, name)
		if name == failAt {
			return errors.New(name + " rejected")
		}
		return nil
	}
	ln := &upgradeListener{}
	return tunUpgradeActions{
		check: func() error { return mark("identity") },
		export: func() (core.RuntimeHandoff, error) {
			return core.RuntimeHandoff{Selections: map[string]string{"Pick": "B"}, AppliedSettings: core.CoreSettings{TestURL: "https://example.com", TestTimeout: 5000, LogLevel: "warning"}}, mark("export")
		},
		validate:     func(core.RuntimeHandoff) error { return mark("validate") },
		shutdown:     func() error { return mark("shutdown") },
		listen:       func() (net.Listener, error) { return ln, mark("listen") },
		recoverProxy: func() error { return mark("recover") },
		restore: func(value core.RuntimeHandoff) error {
			if value.Start.Tun != nil && *value.Start.Tun {
				return mark("restore-tun")
			}
			return mark("restore-original")
		},
		stopPartial: func() error { return mark("cleanup") },
		report:      func(error) { mark("report") },
		ready:       func() error { return mark("ready") },
	}, ln
}

func TestTunUpgradeKeepsOldHostUntilIdentityAndValidationSucceed(t *testing.T) {
	for _, step := range []string{"identity", "export", "validate", "shutdown"} {
		t.Run(step, func(t *testing.T) {
			events := []string{}
			actions, _ := upgradeFixture(&events, step)
			ln, err := runTunUpgrade(actions)
			if err == nil || ln != nil {
				t.Fatal("交接应明确失败")
			}
			for _, called := range events {
				if called == "listen" || called == "restore-tun" || called == "ready" {
					t.Fatalf("早期失败仍变更服务：%v", events)
				}
			}
			if step != "shutdown" {
				for _, called := range events {
					if called == "shutdown" {
						t.Fatalf("授权/预验失败仍停止旧服务：%v", events)
					}
				}
			}
		})
	}
}

func TestTunUpgradeSuccessAcknowledgesOnlyAfterActualRestore(t *testing.T) {
	events := []string{}
	actions, want := upgradeFixture(&events, "")
	ln, err := runTunUpgrade(actions)
	if err != nil || ln != want {
		t.Fatal(err)
	}
	wanted := []string{"identity", "export", "validate", "shutdown", "listen", "recover", "restore-tun", "ready"}
	if !reflect.DeepEqual(events, wanted) {
		t.Fatalf("交接顺序错误：%v", events)
	}
}

func TestTunUpgradeFailureRestoresOriginalBeforeReady(t *testing.T) {
	events := []string{}
	actions, want := upgradeFixture(&events, "restore-tun")
	var reported error
	actions.report = func(err error) { reported = err; events = append(events, "report") }
	baseRestore := actions.restore
	actions.restore = func(value core.RuntimeHandoff) error {
		if value.Selections["Pick"] != "B" {
			t.Fatal("交接丢失选择")
		}
		return baseRestore(value)
	}
	ln, err := runTunUpgrade(actions)
	if err != nil || ln != want || reported == nil || !strings.Contains(reported.Error(), "已恢复原代理连接") {
		t.Fatalf("没有保留可诊断回退宿主：%v %v", err, reported)
	}
	wanted := []string{"identity", "export", "validate", "shutdown", "listen", "recover", "restore-tun", "cleanup", "restore-original", "report", "ready"}
	if !reflect.DeepEqual(events, wanted) {
		t.Fatalf("失败回退顺序错误：%v", events)
	}
}

func TestTunUpgradeHandshakeFailureCleansItsOwnHost(t *testing.T) {
	events := []string{}
	actions, want := upgradeFixture(&events, "ready")
	ln, err := runTunUpgrade(actions)
	if err == nil || ln != nil || !want.closed || events[len(events)-1] != "cleanup" {
		t.Fatalf("握手失败残留代理宿主：%v %v", events, err)
	}
}

func TestTunUpgradeCancellationBeforeShutdownPreservesOldHost(t *testing.T) {
	events := []string{}
	actions, _ := upgradeFixture(&events, "")
	latch := &elevationLatch{}
	validate := actions.validate
	actions.validate = func(value core.RuntimeHandoff) error { err := validate(value); latch.abort(); return err }
	actions.beforeShutdown = latch.working
	ln, err := runTunUpgrade(actions)
	if err == nil || ln != nil {
		t.Fatal("取消的交接仍成功")
	}
	if !reflect.DeepEqual(events, []string{"identity", "export", "validate"}) {
		t.Fatalf("取消后仍关闭旧服务：%v", events)
	}
}

func TestElevationReadyAndAbortAreMutuallyExclusive(t *testing.T) {
	for i := 0; i < 100; i++ {
		latch := &elevationLatch{}
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		var notified atomic.Int32
		var readyErr error
		var aborted bool
		go func() { defer wg.Done(); <-start; readyErr = latch.ready(func() error { notified.Add(1); return nil }) }()
		go func() { defer wg.Done(); <-start; aborted = latch.abort() }()
		close(start)
		wg.Wait()
		if aborted {
			if readyErr == nil || notified.Load() != 0 || latch.state.Load() != elevationAborted {
				t.Fatal("取消后发送了就绪，可能产生迟到停止")
			}
		} else if readyErr != nil || notified.Load() != 1 || latch.state.Load() != elevationReady {
			t.Fatal("已就绪的服务仍被迟到取消终止")
		}
		if latch.abort() {
			t.Fatal("已提交/取消状态再次接受终止")
		}
	}
}
