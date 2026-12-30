package coreadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestValidationGeoPinsOnlyReadOnlyDatabasesAcrossAtomicUpdates(t *testing.T) {
	source := t.TempDir()
	candidate, err := os.MkdirTemp(source, "validate-")
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(source, "Country.mmdb") // Mihomo 认可的旧库名。
	write := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(original, "original")
	write(filepath.Join(source, "core-settings.json"), "private")
	write(filepath.Join(source, "GeoSite.dat"), "updating")
	writer, err := os.OpenFile(filepath.Join(source, "GeoSite.dat"), os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	release, err := PinValidationGeoFiles(source, candidate)
	defer release()
	if err != nil {
		t.Fatal(err)
	}
	for _, unavailable := range []string{"core-settings.json", "GeoSite.dat"} {
		if _, err := os.Lstat(filepath.Join(candidate, unavailable)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("校验目录暴露了私有文件或仍在写入的库 %s: %v", unavailable, err)
		}
	}
	linked := filepath.Join(candidate, "Country.mmdb")
	read := func(path string) string {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	if err := os.WriteFile(linked, []byte("wrong"), 0600); !errors.Is(err, windows.ERROR_SHARING_VIOLATION) || read(original) != "original" {
		t.Fatalf("临时库未能阻止原地写入：%v", err)
	}
	write(filepath.Join(source, "next"), "updated")
	if err := os.Rename(filepath.Join(source, "next"), original); err != nil {
		t.Fatal(err)
	}
	if read(original) != "updated" || read(linked) != "original" {
		t.Fatal("资源更新未原子生效，或已启动的校验读到了中途更新的数据")
	}
	// Mihomo 的损坏恢复先删除旧库，再下载到同名新文件，不能覆盖原库。
	if err := os.Remove(linked); err != nil {
		t.Fatal(err)
	}
	write(linked, "isolated")
	if read(original) != "updated" {
		t.Fatal("隔离校验重新下载文件覆盖了正式资源")
	}
}

func TestIsolatedNativeValidatorUsesWarmGeoIPAndDownloadsOnlyWhenNeeded(t *testing.T) {
	data := minimalGeoDatabase("nodex-isolated-geo")
	for _, item := range []struct {
		name      string
		existing  []byte
		wantCalls int32
	}{{"warm", data, 0}, {"corrupt", []byte("bad"), 1}, {"missing", nil, 1}} {
		t.Run(item.name, func(t *testing.T) {
			source := t.TempDir()
			candidate, err := os.MkdirTemp(source, "validate-")
			if err != nil {
				t.Fatal(err)
			}
			liveFile := filepath.Join(source, "geoip.metadb")
			if item.existing != nil {
				if err := os.WriteFile(liveFile, item.existing, 0600); err != nil {
					t.Fatal(err)
				}
			}
			release, err := PinValidationGeoFiles(source, candidate)
			defer release()
			if err != nil {
				t.Fatal(err)
			}
			var calls atomic.Int32
			geo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.Write(data)
			}))
			defer geo.Close()
			config := fmt.Sprintf("geox-url: {mmdb: %q}\nrules: ['GEOIP,CN,DIRECT', 'MATCH,DIRECT']\n", geo.URL+"/ip")
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestIsolatedValidationProcess$")
			cmd.Env = append(os.Environ(), "NODEX_VALIDATE_HELPER=1", "NODEX_VALIDATE_DIRECTORY="+candidate)
			cmd.Stdin = bytes.NewBufferString(config)
			out, err := cmd.Output()
			var result Reply
			if err != nil || json.Unmarshal(out, &result) != nil || !result.OK || calls.Load() != item.wantCalls {
				t.Fatalf("隔离校验应访问订阅指定资源源 %d 次，实际 %d 次：%s %v", item.wantCalls, calls.Load(), out, err)
			}
			saved, err := os.ReadFile(liveFile)
			if item.existing == nil && !os.IsNotExist(err) || item.existing != nil && (err != nil || !bytes.Equal(saved, item.existing)) {
				t.Fatalf("隔离校验改写了正式库：%v", err)
			}
		})
	}
}

func TestValidationGeoExcludesSymlink(t *testing.T) {
	source := t.TempDir()
	external := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(external, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, filepath.Join(source, "ASN.mmdb")); err != nil {
		if errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD) {
			t.Skip("本机未授权创建符号链接")
		}
		t.Fatal(err)
	}
	candidate, err := os.MkdirTemp(source, "validate-")
	if err != nil {
		t.Fatal(err)
	}
	release, err := PinValidationGeoFiles(source, candidate)
	defer release()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(candidate, "ASN.mmdb")); !os.IsNotExist(err) {
		t.Fatalf("未拒绝符号链接：%v", err)
	}
}
