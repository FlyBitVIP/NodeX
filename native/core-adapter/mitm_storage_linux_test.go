//go:build linux && !android

package coreadapter

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMitmLinuxRejectsPublicStorageAndSymlink(t *testing.T) {
	engine := NewEngine()
	engine.dataDir = t.TempDir()
	if err := os.Chmod(engine.dataDir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.invoke("mitm.get", "{}"); err == nil {
		t.Fatal("调试功能接受可被其他账号访问的存储目录")
	}
	if err := os.Chmod(engine.dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(t.TempDir(), "untouched.json")
	if err := os.WriteFile(original, []byte(`{"hosts":["localhost"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	path := mitmSettingsPath(engine.dataDir)
	if err := os.Symlink(original, path); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.invoke("mitm.get", "{}"); err == nil {
		t.Fatal("调试功能跟随了设置文件符号链接")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"hosts":["localhost"]}`), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.invoke("mitm.configure", `{"hosts":["example.test"]}`); err == nil {
		t.Fatal("调试功能接受可被其他账号读取的私钥文件")
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.invoke("mitm.configure", `{"hosts":["example.test"]}`); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(original)
	if err != nil || string(contents) != `{"hosts":["localhost"]}` {
		t.Fatal("修改调试配置影响外部文件")
	}
}
