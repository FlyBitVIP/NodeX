//go:build windows

package main

import (
	"flag"
	"golang.org/x/sys/windows"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestElevationCLIHelper(t *testing.T) {
	if os.Getenv("NODEX_ELEVATION_HELPER") != "1" {
		return
	}
	flag.CommandLine = flag.NewFlagSet("corehost", flag.ExitOnError)
	os.Args = []string{os.Args[0], "--enable-tun", "--owner-sid", "S-1-5-21-invalid", "--ready-event", `Local\nodex-uac-invalid-00000000-0000-0000-0000-000000000000`, "--data-dir", os.Getenv("NODEX_ELEVATION_DIRECTORY")}
	main()
	os.Exit(0)
}

func TestElevationCLIRejectsBeforeDirectoryOrIPCMutation(t *testing.T) {
	if windows.GetCurrentProcessToken().IsElevated() {
		t.Skip("本测试用于验证普通权限拒绝路径，不触发 UAC")
	}
	dir := filepath.Join(t.TempDir(), "must-not-exist")
	cmd := exec.Command(os.Args[0], "-test.run=^TestElevationCLIHelper$")
	cmd.Env = append(os.Environ(), "NODEX_ELEVATION_HELPER=1", "NODEX_ELEVATION_DIRECTORY="+dir)
	output, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("普通权限CLI没有拒绝：%s", output)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("检查权限前已创建私有目录：%v", err)
	}
}
