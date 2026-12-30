package mactun

import (
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type testRestore func() error

func (restore testRestore) Close() error { return restore() }

// 只替换系统偏好设置的读写，宿主与助手之间仍走完整的请求、确认、关闭协议。
func testPair(t *testing.T, sessions *Sessions, open func(uint16) (io.Closer, error)) (net.Conn, net.Conn, <-chan error) {
	t.Helper()
	host, helper := net.Pipe()
	t.Cleanup(func() { host.Close(); helper.Close() })
	until := time.Now().Add(3 * time.Second)
	host.SetDeadline(until)
	helper.SetDeadline(until)
	result := make(chan error, 1)
	go func() {
		defer helper.Close()
		req, err := ReadRequest(helper)
		if err == nil {
			err = sessions.ServeProxy(helper, req.ProxyPort, open)
		}
		result <- err
	}()
	return host, helper, result
}

func TestProxyCoexistsWithTunAndBlocksUpgrade(t *testing.T) {
	var sessions Sessions
	release, err := sessions.Reserve(true, false)
	if err != nil {
		t.Fatal(err)
	}
	var opens, closes atomic.Int32
	open := func(port uint16) (io.Closer, error) {
		if port != 7890 {
			return nil, errors.New("端口错误")
		}
		opens.Add(1)
		return testRestore(func() error { closes.Add(1); return nil }), nil
	}
	for i := 0; i < 10; i++ {
		host, _, result := testPair(t, &sessions, open)
		proxy, err := StartProxy(host, 7890)
		if err != nil {
			t.Fatal(err)
		}
		other, _, _ := testPair(t, &sessions, open)
		if _, err := StartProxy(other, 7890); err == nil {
			t.Fatal("第二条代理连接抢占了现有会话")
		}
		if _, err := sessions.Reserve(true, true); err == nil {
			t.Fatal("仍有活动会话时不允许升级助手")
		}
		if err = proxy.Close(); err != nil {
			t.Fatal(err)
		}
		if err = <-result; err != nil {
			t.Fatal(err)
		}
		if _, err := sessions.Reserve(true, false); err == nil {
			t.Fatal("关闭代理不应释放 TUN")
		}
	}
	if opens.Load() != 10 || closes.Load() != 10 {
		t.Fatal("重复开关没有成对设置和恢复")
	}
	release()
	if _, err = sessions.Reserve(true, true); err != nil {
		t.Fatal(err)
	}
}

func TestProxyFailureAndRestoreRetry(t *testing.T) {
	var sessions Sessions
	host, _, _ := testPair(t, &sessions, func(uint16) (io.Closer, error) {
		return nil, errors.New("网络偏好设置被锁定")
	})
	if _, err := StartProxy(host, 8080); err == nil || err.Error() != "网络偏好设置被锁定" {
		t.Fatal("开启失败未正确报告", err)
	}
	var attempts atomic.Int32
	host, _, _ = testPair(t, &sessions, func(uint16) (io.Closer, error) {
		return testRestore(func() error {
			if attempts.Add(1) == 1 {
				return errors.New("恢复失败")
			}
			return nil
		}), nil
	})
	session, err := StartProxy(host, 8080)
	if err != nil {
		t.Fatal(err)
	}
	if err = session.Close(); err == nil || err.Error() != "恢复失败" {
		t.Fatal("首次恢复失败没有返回错误", err)
	}
	if _, err := sessions.Reserve(false, true); err == nil {
		t.Fatal("恢复前不能重新接管")
	}
	if err = session.Close(); err != nil || attempts.Load() != 2 {
		t.Fatal("重试未能正确恢复", err)
	}
}

func TestProxyControlLoss(t *testing.T) {
	for _, side := range []string{"宿主", "助手"} {
		t.Run(side, func(t *testing.T) {
			var sessions Sessions
			var restored atomic.Int32
			host, helper, result := testPair(t, &sessions, func(uint16) (io.Closer, error) {
				return testRestore(func() error { restored.Add(1); return nil }), nil
			})
			proxy, err := StartProxy(host, 7890)
			if err != nil {
				t.Fatal(err)
			}
			if side == "宿主" {
				host.Close()
			} else {
				helper.Close()
			}
			select {
			case <-proxy.Done():
			case <-time.After(time.Second):
				t.Fatal("未检测到控制连接异常")
			}
			if err := <-result; err != nil || restored.Load() != 1 {
				t.Fatal("控制连接断开未正确回收代理", err)
			}
			if _, err := sessions.Reserve(true, true); err != nil {
				t.Fatal("控制连接断开后仍阻止升级", err)
			}
		})
	}
}

func TestConcurrentNetworkSessions(t *testing.T) {
	var sessions Sessions
	var group sync.WaitGroup
	var owners [2]atomic.Int32
	for i := 0; i < 24; i++ {
		group.Go(func() {
			tun, proxy := i%3 != 0, i%3 != 1
			for j := 0; j < 500; j++ {
				release, err := sessions.Reserve(tun, proxy)
				if err != nil {
					continue
				}
				if tun && owners[0].Add(1) != 1 || proxy && owners[1].Add(1) != 1 {
					t.Error("发现同一资源存在多个并发所有者")
				}
				if tun {
					owners[0].Add(-1)
				}
				if proxy {
					owners[1].Add(-1)
				}
				release()
			}
		})
	}
	group.Wait()
}
