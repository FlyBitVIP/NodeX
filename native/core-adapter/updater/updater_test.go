package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"nodex/core-adapter/release"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func sign(t *testing.T, manifest Manifest, private ed25519.PrivateKey) []byte {
	t.Helper()
	payload, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(envelope{KeyID: "test", Payload: base64.StdEncoding.EncodeToString(payload), Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(private, payload))})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func fixture(t *testing.T) (Manifest, Options, ed25519.PrivateKey, []byte) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("nodex signed update integration fixture")
	hash := sha256.Sum256(data)
	now := time.Now().UTC()
	m := Manifest{SchemaVersion: 1, Product: "nodex", Channel: "stable", Platform: "windows", Arch: "x64", Version: "0.1.1", Build: 2, PublishedAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Hour), PackageURL: "https://updates.example.test/nodex.exe", Size: int64(len(data)), SHA256: hex.EncodeToString(hash[:])}
	o := Options{Keys: map[string]ed25519.PublicKey{"test": public}, Platform: "windows", Arch: "amd64", Channel: "stable", Build: 1}
	return m, o, private, data
}

func TestManifestIdentitySignatureAndFreshness(t *testing.T) {
	m, o, key, _ := fixture(t)
	if _, err := verify(sign(t, m, key), o, time.Now()); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name   string
		mutate func(*Manifest)
	}{
		{"产品", func(m *Manifest) { m.Product = "other" }},
		{"平台", func(m *Manifest) { m.Platform = "android" }},
		{"架构", func(m *Manifest) { m.Arch = "arm64" }},
		{"渠道", func(m *Manifest) { m.Channel = "beta" }},
		{"降级", func(m *Manifest) { m.Build = 0 }},
		{"过期", func(m *Manifest) { m.ExpiresAt = time.Now().Add(-time.Hour) }},
		{"未来时间", func(m *Manifest) { m.PublishedAt = time.Now().Add(time.Hour) }},
		{"明文地址", func(m *Manifest) { m.PackageURL = "http://example.test/file" }},
		{"外部命令协议", func(m *Manifest) { m.PackageURL = "file:///tmp/file.exe" }},
	} {
		t.Run(test.name, func(t *testing.T) {
			candidate := m
			test.mutate(&candidate)
			if _, err := verify(sign(t, candidate, key), o, time.Now()); err == nil {
				t.Fatal("错误清单被接受")
			}
		})
	}
	raw := sign(t, m, key)
	var outer envelope
	json.Unmarshal(raw, &outer)
	outer.Payload = base64.StdEncoding.EncodeToString([]byte(`{"product":"nodex"}`))
	changed, _ := json.Marshal(outer)
	if _, err := verify(changed, o, time.Now()); err == nil {
		t.Fatal("被篡改内容通过签名")
	}
	outer.KeyID = "unknown"
	changed, _ = json.Marshal(outer)
	if _, err := verify(changed, o, time.Now()); err == nil {
		t.Fatal("未知公钥被接受")
	}
}

func TestDownloadAndRecheckBeforeInstall(t *testing.T) {
	m, o, key, data := fixture(t)
	var raw []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/manifest" {
			w.Write(raw)
			return
		}
		w.Write(data)
	}))
	defer server.Close()
	m.PackageURL = server.URL + "/package"
	o.URL = server.URL + "/manifest"
	o.AllowHTTP = true
	raw = sign(t, m, key)
	dir := t.TempDir()
	value, err := download(context.Background(), o, dir)
	if err != nil {
		t.Fatal(err)
	}
	if value["verified"] != true {
		t.Fatal("下载结果缺少已验证状态")
	}
	prepared, err := prepare(o, dir)
	if err != nil || prepared["build"] != int64(2) {
		t.Fatalf("准备安装失败：%v", err)
	}
	if err = os.WriteFile(value["path"].(string), []byte(strings.Repeat("x", len(data))), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = prepare(o, dir); err == nil {
		t.Fatal("安装前未拒绝被替换的更新包")
	}
}

func TestBrokenDownloadDoesNotCreateInstallReceipt(t *testing.T) {
	for _, scenario := range []string{"大小", "SHA-256"} {
		t.Run(scenario, func(t *testing.T) {
			m, o, key, data := fixture(t)
			var raw []byte
			var downloads atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/manifest" {
					w.Write(raw)
					return
				}
				downloads.Add(1)
				if scenario == "大小" {
					w.Write(data[:3])
				} else {
					w.Write([]byte(strings.Repeat("x", len(data))))
				}
			}))
			defer server.Close()
			m.PackageURL = server.URL + "/package"
			o.URL = server.URL + "/manifest"
			o.AllowHTTP = true
			raw = sign(t, m, key)
			dir := t.TempDir()
			if _, err := download(context.Background(), o, dir); err == nil || !strings.Contains(err.Error(), scenario) {
				t.Fatalf("损坏更新包未产生具体错误：%v", err)
			}
			if downloads.Load() != 2 {
				t.Fatalf("下载尝试次数为 %d，应为两次", downloads.Load())
			}
			if _, err := prepare(o, dir); err == nil {
				t.Fatal("失败下载生成了安装凭据")
			}
			files, err := os.ReadDir(filepath.Join(dir, "updates"))
			if err != nil || len(files) != 0 {
				t.Fatalf("失败后未清理下载文件：%v %v", files, err)
			}
		})
	}
}

func TestDownloadRetriesInterruptedOrStaleResponse(t *testing.T) {
	for _, scenario := range []string{"传输截断", "旧缓存"} {
		t.Run(scenario, func(t *testing.T) {
			m, o, key, data := fixture(t)
			var raw []byte
			var downloads atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Cache-Control") != "no-cache, no-store" || r.Header.Get("Pragma") != "no-cache" {
					t.Error("固定地址的请求未声明重新验证缓存")
				}
				if r.URL.Path == "/manifest" {
					w.Write(raw)
					return
				}
				w.Header().Set("Content-Length", strconv.Itoa(len(data)))
				if downloads.Add(1) == 1 {
					if scenario == "传输截断" {
						w.Write(data[:3])
					} else {
						w.Write([]byte(strings.Repeat("x", len(data))))
					}
					return
				}
				w.Write(data)
			}))
			defer server.Close()
			m.PackageURL = server.URL + "/package"
			o.URL = server.URL + "/manifest"
			o.AllowHTTP = true
			raw = sign(t, m, key)
			dir := t.TempDir()
			if _, err := download(context.Background(), o, dir); err != nil {
				t.Fatalf("未从首次失败恢复：%v", err)
			}
			if downloads.Load() != 2 {
				t.Fatalf("下载尝试次数为 %d，应为两次", downloads.Load())
			}
			if _, err := prepare(o, dir); err != nil {
				t.Fatalf("重试成功后没有已校验的更新包：%v", err)
			}
		})
	}
}

func TestDownloadDoesNotRetryLocalDiskFailure(t *testing.T) {
	m, o, key, data := fixture(t)
	dir := t.TempDir()
	var raw []byte
	var downloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/manifest" {
			w.Write(raw)
			return
		}
		downloads.Add(1)
		if err := os.Remove(filepath.Join(dir, "updates")); err != nil {
			t.Errorf("无法模拟更新暂存目录消失：%v", err)
		}
		w.Write(data)
	}))
	defer server.Close()
	m.PackageURL = server.URL + "/package"
	o.URL = server.URL + "/manifest"
	o.AllowHTTP = true
	raw = sign(t, m, key)
	if _, err := download(context.Background(), o, dir); err == nil || !strings.Contains(err.Error(), "磁盘") {
		t.Fatalf("本地写入失败未返回磁盘错误：%v", err)
	}
	if downloads.Load() != 1 {
		t.Fatalf("发生本地写入错误后发送了 %d 次请求，应为一次", downloads.Load())
	}
}

func TestHandleDoesNotTrustUIProvidedKeysOrURL(t *testing.T) {
	previousURL := ManifestURL
	defer func() { ManifestURL = previousURL }()
	ManifestURL = ""
	var reply struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal([]byte(Handle("updates.check", `{"url":"https://attacker.test","publicKeys":{"fake":"fake"}}`, t.TempDir(), nil)), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.OK {
		t.Fatal("未配置官方发布时错误地接受前端信任配置")
	}
}

func TestPublicConfigDoesNotOverrideInstalledBuild(t *testing.T) {
	_, options, _, _ := fixture(t)
	previous := PublicConfigBase64
	defer func() { PublicConfigBase64 = previous }()
	keys := make(map[string]string)
	for id, key := range options.Keys {
		keys[id] = base64.StdEncoding.EncodeToString(key)
	}
	raw, _ := json.Marshal(map[string]any{"manifestUrl": "https://updates.example.com/android.json", "publicKeys": keys, "currentBuild": 19, "channel": "beta"})
	PublicConfigBase64 = base64.StdEncoding.EncodeToString(raw)
	actual, err := productionOptions()
	if err != nil || actual.URL != "https://updates.example.com/android.json" || actual.Build != release.Current.Build || actual.Channel != "beta" || len(actual.Keys) != 1 {
		t.Fatalf("内置配置未正确生效：%+v %v", actual, err)
	}
	PublicConfigBase64 = "invalid"
	if _, err = productionOptions(); err == nil {
		t.Fatal("损坏配置没有被拒绝")
	}
}

func TestMacOSManifestRequiresDeveloperTeamAndBundleID(t *testing.T) {
	manifest, options, key, _ := fixture(t)
	manifest.Platform, options.Platform = "macos", "macos"
	manifest.PackageID = "app.nodex.client.macos"
	manifest.PublisherIdentity = "A1B2C3D4E5"
	for _, arch := range []string{"amd64", "arm64"} {
		t.Run(arch, func(t *testing.T) {
			manifest.Arch, options.Arch = arch, arch
			manifest.PackageURL = "https://updates.example.test/releases/nodex-macos-" + arch + ".dmg"
			if _, err := verify(sign(t, manifest, key), options, time.Now()); err != nil {
				t.Fatal(err)
			}
		})
	}
	for _, identity := range []struct {
		team   string
		bundle string
	}{
		{"", manifest.PackageID},
		{"a1B2C3D4E5", manifest.PackageID},
		{"Developer ID Application: Nodex (A1B2C3D4E5)", manifest.PackageID},
		{manifest.PublisherIdentity, ""},
		{manifest.PublisherIdentity, "app.nodex.*"},
		{manifest.PublisherIdentity, "app..nodex"},
	} {
		candidate := manifest
		candidate.PublisherIdentity, candidate.PackageID = identity.team, identity.bundle
		if _, err := verify(sign(t, candidate, key), options, time.Now()); err == nil {
			t.Errorf("接受了无效的发布身份：%+v", identity)
		}
	}
}

func TestPublicConfigSelectsFixedManifestForRuntimeArchitecture(t *testing.T) {
	_, options, _, _ := fixture(t)
	previous := PublicConfigBase64
	defer func() { PublicConfigBase64 = previous }()
	keys := map[string]string{"test": base64.StdEncoding.EncodeToString(options.Keys["test"])}

	for _, test := range []struct {
		name     string
		public   map[string]any
		platform string
		arch     string
		expected string
	}{
		{"Windows 固定清单", map[string]any{"manifestBaseUrl": "https://updates.nodex.page", "channel": "stable"}, "windows", "amd64", "https://updates.nodex.page/stable/windows-amd64.json"},
		{"安卓 ARM64", map[string]any{"manifestBaseUrl": "https://updates.nodex.page", "channel": "stable"}, "android", "arm64", "https://updates.nodex.page/stable/android-arm64.json"},
		{"安卓 x86_64", map[string]any{"manifestBaseUrl": "https://updates.nodex.page", "channel": "stable"}, "android", "amd64", "https://updates.nodex.page/stable/android-amd64.json"},
		{"macOS Intel", map[string]any{}, "darwin", "amd64", "https://updates.nodex.page/stable/macos-amd64.json"},
		{"macOS Apple 芯片", map[string]any{}, "darwin", "arm64", "https://updates.nodex.page/stable/macos-arm64.json"},
		{"默认根地址", map[string]any{}, "android", "arm64", "https://updates.nodex.page/stable/android-arm64.json"},
		{"自定义根路径", map[string]any{"manifestBaseUrl": "https://example.test/nodex/", "channel": "stable"}, "android", "amd64", "https://example.test/nodex/stable/android-amd64.json"},
		{"兼容独立清单地址", map[string]any{"manifestUrl": "https://example.test/legacy.json", "manifestBaseUrl": "https://updates.nodex.page"}, "windows", "amd64", "https://example.test/legacy.json"},
	} {
		t.Run(test.name, func(t *testing.T) {
			test.public["publicKeys"] = keys
			raw, err := json.Marshal(test.public)
			if err != nil {
				t.Fatal(err)
			}
			PublicConfigBase64 = base64.StdEncoding.EncodeToString(raw)
			resolved, err := productionOptionsForPlatform(test.platform, test.arch)
			expectedPlatform := test.platform
			if test.platform == "darwin" {
				expectedPlatform = "macos"
			}
			if err != nil || resolved.URL != test.expected || resolved.Platform != expectedPlatform || resolved.Arch != test.arch || resolved.Channel != "stable" {
				t.Fatalf("选择了错误的更新清单：%+v，错误：%v", resolved, err)
			}
		})
	}
}

func TestFixedManifestRequiresCleanHTTPSBase(t *testing.T) {
	for _, base := range []string{
		"http://example.test",
		"https://username:password@example.test",
		"https://example.test/nodex?cache=true",
		"https://example.test/nodex#stable",
	} {
		if _, err := platformManifestURL(base, "stable", "android", "arm64"); err == nil {
			t.Fatalf("接受了无效根地址：%s", base)
		}
	}
	if _, err := platformManifestURL("https://example.test", "..", "android", "arm64"); err == nil {
		t.Fatal("接受了无效更新渠道")
	}
}
