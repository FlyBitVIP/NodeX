//go:build windows

package coreadapter

import (
	"errors"
	"golang.org/x/sys/windows/registry"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeStartupRegistry struct {
	values map[string]string
	fail   error
	writes int
}

func (f *fakeStartupRegistry) GetStringValue(name string) (string, uint32, error) {
	if f.fail != nil {
		return "", 0, f.fail
	}
	value, ok := f.values[name]
	if !ok {
		return "", 0, registry.ErrNotExist
	}
	return value, registry.SZ, nil
}
func (f *fakeStartupRegistry) SetStringValue(name, value string) error {
	if f.fail != nil {
		return f.fail
	}
	f.values[name] = value
	f.writes++
	return nil
}
func (f *fakeStartupRegistry) DeleteValue(name string) error {
	if f.fail != nil {
		return f.fail
	}
	delete(f.values, name)
	f.writes++
	return nil
}
func (f *fakeStartupRegistry) Close() error { return nil }

func startupFixture(t *testing.T) (*fakeStartupRegistry, string) {
	t.Helper()
	folder := filepath.Join(t.TempDir(), "App With Spaces")
	if err := os.MkdirAll(folder, 0700); err != nil {
		t.Fatal(err)
	}
	ui := filepath.Join(folder, "nodex.exe")
	if err := os.WriteFile(ui, []byte("test-placeholder"), 0600); err != nil {
		t.Fatal(err)
	}
	previousFactory, previousExe := startupRegistryFactory, startupExecutable
	fake := &fakeStartupRegistry{values: map[string]string{}}
	startupRegistryFactory = func(bool) (startupRegistry, error) { return fake, nil }
	startupExecutable = func() (string, error) { return filepath.Join(folder, "nodex-corehost.exe"), nil }
	t.Cleanup(func() { startupRegistryFactory = previousFactory; startupExecutable = previousExe })
	return fake, ui
}
func TestStartupUsesQuotedSiblingUIAndPreservesOtherInstallation(t *testing.T) {
	fake, ui := startupFixture(t)
	value, err := startupGet()
	if err != nil || value.(map[string]bool)["enabled"] || fake.writes != 0 {
		t.Fatalf("默认启动状态无效：%v %v", value, err)
	}
	value, err = startupSet(true)
	if err != nil || !value.(map[string]bool)["enabled"] {
		t.Fatal(err)
	}
	command := fake.values[startupRegistryName]
	if command != `"`+ui+`"` || strings.Contains(command, "corehost") {
		t.Fatalf("登录启动注册了错误程序或未引号包裹：%q", command)
	}
	value, err = startupGet()
	if err != nil || !value.(map[string]bool)["enabled"] {
		t.Fatal("未读到实际启动项")
	}
	if _, err := startupSet(false); err != nil {
		t.Fatal(err)
	}
	if _, ok := fake.values[startupRegistryName]; ok {
		t.Fatal("本安装启动项没有移除")
	}
	fake.values[startupRegistryName] = `"C:\Other\nodex.exe"`
	if _, err := startupSet(false); err != nil {
		t.Fatal(err)
	}
	if fake.values[startupRegistryName] != `"C:\Other\nodex.exe"` {
		t.Fatal("禁用本安装时误删其他路径启动项")
	}
}
func TestStartupMissingUIAndRegistryFailuresAreExplicit(t *testing.T) {
	fake, ui := startupFixture(t)
	if err := os.Remove(ui); err != nil {
		t.Fatal(err)
	}
	if _, err := startupSet(true); err == nil || fake.writes != 0 {
		t.Fatal("缺少UI仍写入登录启动项")
	}
	fake.fail = errors.New("simulated denied")
	if _, err := startupGet(); err == nil {
		t.Fatal("启动项读取失败被当作默认关闭")
	}
}

func TestStartupCoreSubdirectoryUsesRootLauncher(t *testing.T) {
	fake, ui := startupFixture(t)
	startupExecutable = func() (string, error) { return filepath.Join(filepath.Dir(ui), "core", "nodex-corehost.exe"), nil }
	if _, err := startupSet(true); err != nil {
		t.Fatal(err)
	}
	if fake.values[startupRegistryName] != `"`+ui+`"` {
		t.Fatal("新布局的登录启动项没有指向根 launcher")
	}
}
