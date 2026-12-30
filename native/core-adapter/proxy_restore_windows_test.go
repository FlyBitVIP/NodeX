//go:build windows

package coreadapter

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"golang.org/x/sys/windows/registry"
)

type fakeProxyRegistry struct {
	values     map[string]proxyValue
	writes     []string
	readError  error
	writeError error
	failField  string
}

func (f *fakeProxyRegistry) GetIntegerValue(name string) (uint64, uint32, error) {
	if f.readError != nil {
		return 0, 0, f.readError
	}
	v, ok := f.values[name]
	if !ok || !v.Exists {
		return 0, 0, registry.ErrNotExist
	}
	return v.Integer, registry.DWORD, nil
}

func (f *fakeProxyRegistry) GetStringValue(name string) (string, uint32, error) {
	if f.readError != nil {
		return "", 0, f.readError
	}
	v, ok := f.values[name]
	if !ok || !v.Exists {
		return "", 0, registry.ErrNotExist
	}
	return v.String, registry.SZ, nil
}
func (f *fakeProxyRegistry) SetStringValue(name, value string) error {
	if f.writeError != nil && (f.failField == "" || f.failField == name) {
		return f.writeError
	}
	f.writes = append(f.writes, name)
	f.values[name] = proxyValue{Exists: true, String: value, Kind: "string"}
	return nil
}
func (f *fakeProxyRegistry) SetDWordValue(name string, value uint32) error {
	if f.writeError != nil && (f.failField == "" || f.failField == name) {
		return f.writeError
	}
	f.writes = append(f.writes, name)
	f.values[name] = proxyValue{Exists: true, Integer: uint64(value), Kind: "integer"}
	return nil
}
func (f *fakeProxyRegistry) DeleteValue(name string) error {
	if f.writeError != nil && (f.failField == "" || f.failField == name) {
		return f.writeError
	}
	f.writes = append(f.writes, name)
	delete(f.values, name)
	return nil
}

func validProxyBackup() proxyBackup {
	return proxyBackup{Server: "127.0.0.1:45678", Values: map[string]proxyValue{"ProxyServer": {Exists: true, String: "prior.example:8080", Kind: "string"}, "ProxyOverride": {Exists: true, String: "localhost", Kind: "string"}, "AutoConfigURL": {Exists: true, String: "https://example.invalid/proxy.pac", Kind: "string"}, "ProxyEnable": {Exists: true, Integer: 0, Kind: "integer"}}}
}
func saveTestProxyBackup(t *testing.T, dir string, backup proxyBackup) string {
	t.Helper()
	path := filepath.Join(dir, "system-proxy-backup.json")
	data, _ := json.Marshal(backup)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestProxyRecoveryWithoutBackupDoesNotAccessRegistry(t *testing.T) {
	err := restoreProxyBackup(t.TempDir(), func() (proxyRegistry, func(), error) { t.Fatal("无快照不应访问注册表"); return nil, nil, nil }, func() error { t.Fatal("无快照不应通知系统"); return nil })
	if err != nil {
		t.Fatal(err)
	}
}

func TestRecoveryFailureIsVisibleAndCannotPretendCoreStarted(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "system-proxy-backup.json")
	if err := os.WriteFile(path, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	e := NewEngine()
	if err := e.Initialize(dir); err != nil {
		t.Fatal(err)
	}
	if err := e.RecoverSystemProxy(); err == nil || e.state != "error" || e.lastError == "" {
		t.Fatal("恢复失败没有可见错误状态")
	}
	var reply Reply
	json.Unmarshal([]byte(e.Invoke("core.start", `{"config":"rules: ['MATCH,DIRECT']"}`)), &reply)
	if reply.OK || reply.Error == nil || reply.Error.Code != "SYSTEM_PROXY_RECOVERY_FAILED" || e.generation != 0 {
		t.Fatal("恢复失败仍伪装启动成功")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := e.RecoverSystemProxy(); err != nil || e.state != "stopped" || e.lastError != "" {
		t.Fatal("恢复条件修复后未能重新初始化")
	}
}
func TestProxyRecoveryOnlyRestoresStillOwnedAddress(t *testing.T) {
	for _, owned := range []bool{true, false} {
		t.Run(map[bool]string{true: "owned", false: "changed-by-user"}[owned], func(t *testing.T) {
			dir := t.TempDir()
			path := saveTestProxyBackup(t, dir, validProxyBackup())
			current := "127.0.0.1:45678"
			if !owned {
				current = "another.example:8888"
			}
			store := &fakeProxyRegistry{values: ownedProxyValues(current)}
			notifications := 0
			err := restoreProxyBackup(dir, func() (proxyRegistry, func(), error) { return store, func() {}, nil }, func() error { notifications++; return nil })
			if err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatal("成功处理后遗留快照未清理")
			}
			if owned {
				if store.values["ProxyServer"].String != "prior.example:8080" || store.values["ProxyEnable"].Integer != 0 || len(store.writes) != 4 || notifications != 1 {
					t.Fatalf("旧设置没有完整恢复：%+v", store)
				}
			} else {
				if len(store.writes) != 0 || store.values["ProxyServer"].String != current || notifications != 0 {
					t.Fatal("覆盖了用户的新系统代理")
				}
			}
		})
	}
}
func TestProxyRecoveryErrorsKeepSnapshotAndReportFailure(t *testing.T) {
	for _, kind := range []string{"invalid", "open", "read", "write", "notify"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			backup := validProxyBackup()
			if kind == "invalid" {
				backup.Values = nil
			}
			path := saveTestProxyBackup(t, dir, backup)
			store := &fakeProxyRegistry{values: map[string]proxyValue{"ProxyServer": {Exists: true, String: backup.Server, Kind: "string"}}}
			if kind == "read" {
				store.readError = errors.New("read denied")
			}
			if kind == "write" {
				store.writeError = errors.New("write denied")
			}
			err := restoreProxyBackup(dir, func() (proxyRegistry, func(), error) {
				if kind == "open" {
					return nil, nil, errors.New("open denied")
				}
				return store, func() {}, nil
			}, func() error {
				if kind == "notify" {
					return errors.New("notify failed")
				}
				return nil
			})
			if err == nil {
				t.Fatal("恢复错误被伪装为成功")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatal("恢复失败删除了唯一快照")
			}
			if kind == "invalid" && len(store.writes) != 0 {
				t.Fatal("损坏快照修改了系统设置")
			}
		})
	}
}
func (f *fakeProxyRegistry) open() (proxyRegistry, func(), error) {
	return f, func() {}, nil
}

func TestWindowsProxyRetriesEveryRecoveryStep(t *testing.T) {
	for _, field := range []string{"ProxyEnable", "AutoConfigURL", "ProxyOverride", "ProxyServer", "notify"} {
		t.Run(field, func(t *testing.T) {
			dir, backup := t.TempDir(), validProxyBackup()
			path := saveTestProxyBackup(t, dir, backup)
			store := &fakeProxyRegistry{values: ownedProxyValues(backup.Server), writeError: errors.New("模拟写入失败"), failField: field}
			notifications := 0
			notify := func() error {
				notifications++
				if field == "notify" && notifications == 1 {
					return errors.New("模拟通知失败")
				}
				return nil
			}
			if restoreProxyBackup(dir, store.open, notify) == nil {
				t.Fatal("部分恢复不应报告成功")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatal("丢失唯一备份", err)
			}
			store.writeError = nil
			if err := restoreProxyBackup(dir, store.open, notify); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(store.values, backup.Values) || len(store.writes) != 4 {
				t.Fatalf("重试未恢复全部字段或重复改写：%+v", store)
			}
			if (field == "notify" && notifications != 2) || (field != "notify" && notifications != 1) {
				t.Fatalf("系统通知次数异常：%d", notifications)
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatal("成功后仍残留备份")
			}
		})
	}
}

func TestWindowsProxyRestorePreservesExternalFields(t *testing.T) {
	backup := validProxyBackup()
	for _, field := range []string{"ProxyEnable", "AutoConfigURL", "ProxyOverride"} {
		t.Run(field, func(t *testing.T) {
			dir := t.TempDir()
			saveTestProxyBackup(t, dir, backup)
			store := &fakeProxyRegistry{values: ownedProxyValues(backup.Server)}
			if field == "ProxyEnable" {
				delete(store.values, field)
			} else {
				store.values[field] = proxyValue{Kind: "string", Exists: true, String: "external"}
			}
			if err := restoreProxyBackup(dir, store.open, func() error { return nil }); err != nil {
				t.Fatal(err)
			}
			want := validProxyBackup().Values
			if field == "ProxyEnable" {
				delete(want, field)
			} else {
				want[field] = proxyValue{Kind: "string", Exists: true, String: "external"}
			}
			if !reflect.DeepEqual(store.values, want) || len(store.writes) != 3 {
				t.Fatalf("恢复时覆盖了外部字段：%+v", store)
			}
		})
	}
}

func TestWindowsProxyEnableRollsBackFailures(t *testing.T) {
	for _, field := range []string{"ProxyServer", "ProxyOverride", "AutoConfigURL", "ProxyEnable", "notify"} {
		t.Run(field, func(t *testing.T) {
			dir, backup := t.TempDir(), validProxyBackup()
			store := &fakeProxyRegistry{values: validProxyBackup().Values, writeError: errors.New("模拟写入失败"), failField: field}
			notifications := 0
			err := enableWindowsProxy(dir, backup.Server, store.open, func() error {
				notifications++
				if field == "notify" && notifications == 1 {
					return errors.New("模拟通知失败")
				}
				return nil
			})
			if err == nil || !reflect.DeepEqual(store.values, backup.Values) {
				t.Fatalf("启用失败未完整回滚：%v %+v", err, store)
			}
			if _, err := os.Stat(filepath.Join(dir, windowsProxyBackupFile)); !os.IsNotExist(err) {
				t.Fatalf("回滚成功后仍残留旧快照：%v", err)
			}
		})
	}
}

func TestWindowsProxyRepeatedEnablePreservesEditsAndBackup(t *testing.T) {
	dir, backup := t.TempDir(), validProxyBackup()
	store := &fakeProxyRegistry{values: validProxyBackup().Values}
	notify := func() error { return nil }
	if err := enableWindowsProxy(dir, backup.Server, store.open, notify); err != nil {
		t.Fatal(err)
	}
	custom := proxyValue{Kind: "string", Exists: true, String: "outside.example"}
	store.values["ProxyOverride"] = custom
	store.writes = nil
	if err := enableWindowsProxy(dir, backup.Server, store.open, notify); err != nil || len(store.writes) != 0 {
		t.Fatalf("重复开启改写了代理：%v %+v", err, store)
	}
	if err := restoreProxyBackup(dir, store.open, notify); err != nil {
		t.Fatal(err)
	}
	backup.Values["ProxyOverride"] = custom
	if !reflect.DeepEqual(store.values, backup.Values) {
		t.Fatalf("重复开启丢失了原始快照或外部更改：%+v", store)
	}
}
