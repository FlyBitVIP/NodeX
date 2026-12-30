package updater

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestVerifiedPackageReuseAndTamperRecovery(t *testing.T) {
	for _, target := range []struct{ platform, arch, extension, publisher string }{
		{"windows", "amd64", ".exe", ""},
		{"android", "arm64", ".apk", ""},
		{"macos", "amd64", ".dmg", "nodex-standalone"},
		{"macos", "arm64", ".dmg", "nodex-standalone"},
		{"macos", "arm64", ".dmg", "A1B2C3D4E5"},
		{"linux", "amd64", ".tar.xz", ""},
		{"linux", "arm64", ".tar.xz", ""},
	} {
		t.Run(strings.TrimSuffix(target.platform+"/"+target.arch+"/"+target.publisher, "/"), func(t *testing.T) {
			m, o, key, data := fixture(t)
			o.Platform, m.Platform, o.AllowHTTP = target.platform, target.platform, true
			o.Arch, m.Arch = target.arch, target.arch
			if target.platform == "macos" {
				m.PackageID, m.PublisherIdentity = "app.nodex.client.macos", target.publisher
			}
			var signed atomic.Value
			var manifests, packages atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/manifest" {
					manifests.Add(1)
					_, _ = w.Write(signed.Load().([]byte))
					return
				}
				packages.Add(1)
				_, _ = w.Write(data)
			}))
			defer server.Close()
			m.PackageURL, o.URL = server.URL+"/package", server.URL+"/manifest"
			dir := t.TempDir()
			signed.Store(sign(t, m, key))
			result, err := download(context.Background(), o, dir)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "updates", m.SHA256+target.extension)
			if result["path"] != path || result["verified"] != true {
				t.Fatalf("下载结果未指向对应平台的已验证缓存：%v", result)
			}
			m.Build++
			signed.Store(sign(t, m, key))
			for range 20 {
				if _, err := download(context.Background(), o, dir); err != nil {
					t.Fatal(err)
				}
			}
			if manifests.Load() != 21 || packages.Load() != 1 {
				t.Fatalf("复用包时应重新验签但不重下包，清单 %d，安装包 %d", manifests.Load(), packages.Load())
			}
			if next, err := prepare(o, dir); err != nil || next["build"] != m.Build || next["path"] != path ||
				next["packageId"] != m.PackageID || next["publisherIdentity"] != m.PublisherIdentity || next["verified"] != true {
				t.Fatalf("安装前未返回最新凭据对应的安装包和发布身份：%v %v", next, err)
			}
			m.ExpiresAt = time.Now().Add(-time.Second)
			signed.Store(sign(t, m, key))
			if _, err := download(context.Background(), o, dir); err == nil || packages.Load() != 1 {
				t.Fatal("缓存不能绕过过期清单校验")
			}
			m.ExpiresAt = time.Now().Add(time.Hour)
			signed.Store(sign(t, m, key))
			if err := os.WriteFile(path, bytes.Repeat([]byte("!"), len(data)), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := prepare(o, dir); err == nil {
				t.Fatal("安装前未拒绝内容被替换的同长度缓存")
			}
			if _, err := download(context.Background(), o, dir); err != nil || packages.Load() != 2 {
				t.Fatalf("同长度不同哈希的缓存没有重新下载：%v", err)
			}
			if _, err := prepare(o, dir); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestUpdatePruneKeepsCurrentPendingAndUnrelatedFiles(t *testing.T) {
	for _, platform := range []string{"windows", "android", "macos", "linux"} {
		t.Run(platform, func(t *testing.T) {
			testUpdatePrune(t, platform)
		})
	}
}

func testUpdatePrune(t *testing.T, platform string) {
	t.Helper()
	m, o, key, _ := fixture(t)
	o.Platform, m.Platform = platform, platform
	if platform == "macos" {
		m.PackageID, m.PublisherIdentity = "app.nodex.client.macos", "nodex-standalone"
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, pendingManifestName), sign(t, m, key), 0600); err != nil {
		t.Fatal(err)
	}
	latest := m
	latest.Build++
	latest.SHA256 = strings.Repeat("a", 64)
	current, previous := filepath.Base(packagePath(dir, latest)), filepath.Base(packagePath(dir, m))
	// Linux 缓存名以 .tar.xz 结尾，filepath.Ext 只会保留末尾的 .xz。
	stale := strings.Repeat("b", 64) + current[64:]
	recent := strings.Repeat("c", 64) + current[64:]
	wanted := map[string]bool{
		current: true, previous: true, stale: false, recent: true, "download-123.part": false,
		"pending-manifest.json237.tmp": false, "download-user.part": true, "custom.exe": true, "Nodex.dmg": true,
		"Nodex.tar.xz": true, strings.Repeat("d", 64) + ".xz": true,
	}
	past := time.Now().Add(-25 * time.Hour)
	for name := range wanted {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
		if name != recent {
			if err := os.Chtimes(path, past, past); err != nil {
				t.Fatal(err)
			}
		}
	}
	prunePackages(dir, o, latest)
	for name, keep := range wanted {
		if _, err := os.Stat(filepath.Join(dir, name)); (err == nil) != keep {
			t.Fatalf("%s 预期保留 %v，实际 %v", name, keep, err)
		}
	}
	o.Build = latest.Build
	prunePackages(dir, o, latest)
	for _, name := range []string{current, previous} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("已安装的旧包尚未回收 %s", name)
		}
	}
}
