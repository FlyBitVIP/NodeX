//go:build darwin && !ios

package main

import (
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// 只模拟系统锁内的读写边界，测试不会访问或修改本机代理。
func testProxySession(t *testing.T, services proxyServices) proxySession {
	t.Helper()
	return proxySession{
		path: filepath.Join(t.TempDir(), "proxy.json"),
		update: func(restore bool, edit func(proxyServices) (proxyServices, error)) error {
			state := make(proxyServices)
			for id, fields := range services {
				state[id] = make(proxyFields)
				for key := range localProxy(0) {
					if value, ok := fields[key]; ok {
						state[id][key] = value
					}
				}
			}
			changes, err := edit(state)
			if err != nil {
				return err
			}
			for id, patch := range changes {
				for key, value := range patch {
					if value == nil {
						delete(services[id], key)
					} else {
						services[id][key] = value
					}
				}
			}
			return nil
		},
	}
}

func TestSystemProxyRestoresNetworkServices(t *testing.T) {
	wifi := proxyFields{
		"ProxyAutoConfigEnable": 1.0, "ProxyAutoConfigURLString": "https://example.test/proxy.pac",
		"ExceptionsList": []string{"*.local", "localhost"},
	}
	ethernet := proxyFields{"HTTPEnable": 0.0, "HTTPProxy": "old", "HTTPPort": 123.0, "SOCKSEnable": 1.0}
	services := proxyServices{"wifi": maps.Clone(wifi), "ethernet": maps.Clone(ethernet)}
	s := testProxySession(t, services)
	if err := s.enable(7890); err != nil {
		t.Fatal(err)
	}
	for id, fields := range services {
		for field, value := range localProxy(7890) {
			if fields[field] != value {
				t.Fatalf("%s 未接管 %s", id, field)
			}
		}
	}
	if services["wifi"]["ProxyAutoConfigURLString"] != wifi["ProxyAutoConfigURLString"] {
		t.Fatal("接管时误改 PAC 地址")
	}
	services["wifi"]["HTTPEnable"] = true
	services["wifi"]["ProxyAutoConfigEnable"] = false
	services["wifi"]["ExceptionsList"] = []string{"*.example.test"}
	wifi["ExceptionsList"] = []string{"*.example.test"}
	services["new"] = localProxy(9999)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal("重复关闭应为空操作", err)
	}
	if !reflect.DeepEqual(services, proxyServices{"wifi": wifi, "ethernet": ethernet, "new": localProxy(9999)}) {
		t.Fatalf("未按各服务独立恢复或覆盖其他配置 %v", services)
	}
}

func TestSystemProxyRespectsOwnership(t *testing.T) {
	services := proxyServices{"wifi": {"HTTPProxy": "old", "ProxyAutoDiscoveryEnable": 1.0}, "removed": {}}
	s := testProxySession(t, services)
	if err := s.enable(7890); err != nil {
		t.Fatal(err)
	}
	delete(services, "removed")
	services["wifi"]["HTTPPort"] = 8181.0
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	got := services["wifi"]
	if got["HTTPPort"] != 8181.0 || got["HTTPProxy"] != "127.0.0.1" || got["HTTPEnable"] != 1.0 ||
		got["HTTPSProxy"] != nil || got["HTTPSPort"] != nil || got["ProxyAutoDiscoveryEnable"] != 0.0 {
		t.Fatalf("未保留外部接管的端点或未撤销剩余端点 %v", got)
	}
}

func TestSystemProxyRollsBackAndRecoversAfterCrash(t *testing.T) {
	services := proxyServices{"wifi": {}}
	s := testProxySession(t, services)
	apply := s.update
	s.update = func(restore bool, edit func(proxyServices) (proxyServices, error)) error {
		if err := apply(restore, edit); err != nil {
			return err
		}
		if !restore {
			return errors.New("模拟系统已提交但应用失败")
		}
		return nil
	}
	if s.enable(7890) == nil || len(services["wifi"]) != 0 {
		t.Fatalf("系统应用失败后未回滚 %v", services)
	}
	s.update = apply
	if err := s.enable(7890); err != nil {
		t.Fatal(err)
	}
	// 模拟助手被强杀后仅能依赖磁盘快照，且首次清理遇到偏好设置锁。
	restarted := proxySession{path: s.path, update: func(bool, func(proxyServices) (proxyServices, error)) error {
		return errors.New("模拟系统偏好设置正忙")
	}}
	if restarted.Close() == nil {
		t.Fatal("恢复失败未上报")
	}
	if _, err := os.Stat(s.path); err != nil {
		t.Fatal("恢复失败后备份丢失", err)
	}
	restarted.update = apply
	if err := restarted.Close(); err != nil || len(services["wifi"]) != 0 {
		t.Fatalf("恢复重试失败 %v %v", err, services)
	}
}

func TestSystemProxyRefusesUnsafeChanges(t *testing.T) {
	services := proxyServices{}
	s := testProxySession(t, services)
	if s.enable(7890) == nil {
		t.Fatal("没有可用的网络服务时应报错")
	}
	services["wifi"] = proxyFields{}
	if s.enable(0) == nil {
		t.Fatal("不应允许端口 0")
	}
	if err := os.WriteFile(s.path, []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	if s.enable(7890) == nil || len(services["wifi"]) != 0 {
		t.Fatal("备份损坏时不能继续接管")
	}
}
