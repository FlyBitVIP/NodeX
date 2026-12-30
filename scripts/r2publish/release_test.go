package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type planFixture struct {
	t      *testing.T
	dist   string
	config publicConfig
	key    ed25519.PrivateKey
}

func newPlanFixture(t *testing.T) planFixture {
	t.Helper()
	dist, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"stable", "releases"} {
		if err := os.Mkdir(filepath.Join(dist, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keys := fmt.Sprintf(`{"publicKeys":{"release-1":%q}}`, base64.StdEncoding.EncodeToString(pub))
	config, err := parsePublicConfig([]byte(keys))
	if err != nil {
		t.Fatal(err)
	}
	return planFixture{t: t, dist: dist, config: config, key: priv}
}

func (f planFixture) write(key string, raw []byte) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.dist, filepath.FromSlash(key)), raw, 0600); err != nil {
		f.t.Fatal(err)
	}
}

func (f planFixture) envelope(payload manifest) []byte {
	f.t.Helper()
	encoded, err := json.Marshal(payload)
	if err != nil {
		f.t.Fatal(err)
	}
	wrapped, err := json.Marshal(map[string]string{
		"keyId":     "release-1",
		"payload":   base64.StdEncoding.EncodeToString(encoded),
		"signature": base64.StdEncoding.EncodeToString(ed25519.Sign(f.key, encoded)),
	})
	if err != nil {
		f.t.Fatal(err)
	}
	return wrapped
}

func (f planFixture) add(target releaseTarget) manifest {
	f.t.Helper()
	key := "releases/" + target.file
	raw := []byte(target.platform + "-" + target.arch + " fixture package")
	now := time.Now().UTC()
	payload := manifest{
		SchemaVersion: 1, Product: "nodex", Channel: "stable", Platform: target.platform, Arch: target.arch, Version: "v2026.1123.231311", Build: 217609991,
		PackageURL: f.config.ManifestBaseURL + "/" + key, SHA256: fmt.Sprintf("%x", sha256.Sum256(raw)), Size: int64(len(raw)), PublisherIdentity: "Nodex",
		PublishedAt: now.Add(-time.Minute).Format(time.RFC3339Nano), ExpiresAt: now.Add(time.Minute).Format(time.RFC3339Nano),
	}
	if target.platform == "android" {
		payload.PackageID = "com.nodex"
		payload.PublisherIdentity = "sha256:" + strings.Repeat("ab", 32)
	}
	if target.platform == "macos" {
		payload.PackageID = "app.nodex.client.macos"
		payload.PublisherIdentity = "ABCDE12345"
	}
	f.write(key, raw)
	f.write(target.manifestKey(), f.envelope(payload))
	if target.platform == "linux" {
		f.write(key+".asc", []byte("-----BEGIN PGP SIGNATURE-----\n\ntest\n-----END PGP SIGNATURE-----\n"))
	}
	return payload
}

func (f planFixture) wantPlanError(substring string) {
	f.t.Helper()
	if _, err := prepareRelease(f.dist, f.config); err == nil || !strings.Contains(err.Error(), substring) {
		f.t.Fatalf("预期错误包含 %q，得到 %v", substring, err)
	}
}

func TestPrepareReleaseFixedAllowlistAndHashes(t *testing.T) {
	f := newPlanFixture(t)
	for _, target := range releaseTargets {
		f.add(target)
	}
	f.write(universalAPK, []byte{'P', 'K', 3, 4, 0})
	f.write("r2.yaml", []byte("credentials fixture"))
	f.write("releases/unrelated.zip", []byte("unexpected artifact"))
	f.write("stable/unrelated.json", []byte("unexpected manifest"))
	planned, err := prepareRelease(f.dist, f.config)
	if err != nil {
		t.Fatal(err)
	}
	keys := func(list []releaseFile) []string {
		result := make([]string, 0, len(list))
		for _, entry := range list {
			raw, err := os.ReadFile(entry.Path)
			if err != nil {
				t.Fatal(err)
			}
			digest := md5.Sum(raw)
			if entry.Path != filepath.Join(f.dist, filepath.FromSlash(entry.Key)) || entry.Build != 217609991 || entry.Size != int64(len(raw)) ||
				entry.SHA256 != fmt.Sprintf("%x", sha256.Sum256(raw)) || entry.MD5 != base64.StdEncoding.EncodeToString(digest[:]) ||
				entry.Bytes != nil && !bytes.Equal(entry.Bytes, raw) {
				t.Fatalf("发布项的校验信息无效：%s", entry.Key)
			}
			result = append(result, entry.Key)
		}
		return result
	}
	if got := keys(planned.Manifests); !reflect.DeepEqual(got, []string{
		"stable/windows-amd64.json", "stable/android-amd64.json", "stable/android-arm64.json", "stable/linux-amd64.json", "stable/linux-arm64.json",
		"stable/macos-amd64.json", "stable/macos-arm64.json",
	}) {
		t.Fatalf("清单不符合固定路径：%v", got)
	}
	if got := keys(planned.Artifacts); !reflect.DeepEqual(got, []string{
		"releases/nodex-windows-amd64-setup.exe", "releases/nodex-android-amd64.apk", "releases/nodex-android-arm64.apk",
		"releases/nodex-linux-amd64.tar.xz", "releases/nodex-linux-amd64.tar.xz.asc", "releases/nodex-linux-arm64.tar.xz", "releases/nodex-linux-arm64.tar.xz.asc",
		"releases/nodex-macos-amd64.dmg", "releases/nodex-macos-arm64.dmg", universalAPK,
	}) {
		t.Fatalf("安装包不符合固定路径：%v", got)
	}
}

func TestPrepareReleaseValidatesMacOSManifestAndArtifactPair(t *testing.T) {
	f := newPlanFixture(t)
	target := releaseTarget{"macos", "arm64", "nodex-macos-arm64.dmg", macOSMIME}
	payload := f.add(target)
	unsignedKey := "releases/nodex-macos-arm64-unsigned.dmg"
	f.write(unsignedKey, []byte("本机检查用 DMG"))
	plan, err := prepareRelease(f.dist, f.config)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Manifests) != 1 || plan.Manifests[0].Key != "stable/macos-arm64.json" ||
		len(plan.Artifacts) != 1 || plan.Artifacts[0].Key != "releases/nodex-macos-arm64.dmg" || plan.Artifacts[0].ContentType != "application/x-apple-diskimage" {
		t.Fatal("macOS 单架构发布应只包含对应的正式 DMG 和清单")
	}
	for _, tc := range []struct {
		name, want string
		mutate     func(*manifest)
	}{
		{"无签名检查包地址", "固定发布路径", func(item *manifest) { item.PackageURL = f.config.ManifestBaseURL + "/" + unsignedKey }},
		{"架构不匹配", "元数据无效", func(item *manifest) { item.Arch = "amd64" }},
		{"缺少发布者", "缺少平台签名身份", func(item *manifest) { item.PublisherIdentity = "" }},
		{"Bundle ID 无效", "缺少平台签名身份", func(item *manifest) { item.PackageID = "app..nodex" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := planFixture{t: t, dist: f.dist, config: f.config, key: f.key}
			changed := payload
			tc.mutate(&changed)
			f.write(target.manifestKey(), f.envelope(changed))
			f.wantPlanError(tc.want)
		})
	}
	payload.PublisherIdentity = "nodex-standalone"
	f.write(target.manifestKey(), f.envelope(payload))
	if _, err := prepareRelease(f.dist, f.config); err != nil {
		t.Fatal(err)
	}
	f.write("releases/"+target.file, []byte("too late"))
	f.wantPlanError("与签名清单不一致")
}

func TestPrepareReleaseRejectsIncompleteOrChangedArtifacts(t *testing.T) {
	f := newPlanFixture(t)
	f.wantPlanError("没有可发布")
	amd, arm := releaseTargets[1], releaseTargets[2]
	f.add(amd)
	f.wantPlanError("Android 必须提供同一版本")
	armPayload := f.add(arm)
	armPayload.Build++
	f.write(arm.manifestKey(), f.envelope(armPayload))
	f.wantPlanError("Android 必须提供同一版本")
	f.add(arm)
	f.wantPlanError(universalAPK)
	f.write(universalAPK, []byte("not a zip"))
	f.wantPlanError("不是 APK 格式")
	f.write("releases/"+amd.file, []byte("tampered"))
	f.wantPlanError("与签名清单不一致")
}

func TestManifestAllowsOnlyExplicitLegacyRemoteData(t *testing.T) {
	f := newPlanFixture(t)
	linux := releaseTargets[3]
	payload := f.add(linux)
	key := linux.manifestKey()
	verifyFailure := func(raw []byte, allowOld bool, want string) {
		t.Helper()
		if _, err := verifyManifest(raw, key, f.config, allowOld); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("预期错误包含 %q，得到 %v", want, err)
		}
	}
	var envelope map[string]string
	if err := json.Unmarshal(f.envelope(payload), &envelope); err != nil {
		t.Fatal(err)
	}
	envelope["signature"] = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
	modified, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	verifyFailure(modified, false, "签名验证失败")
	payload.PackageURL = strings.TrimSuffix(payload.PackageURL, ".xz") + ".gz"
	verifyFailure(f.envelope(payload), false, "固定发布路径")
	payload.PackageURL += "?bad=1"
	verifyFailure(f.envelope(payload), true, "固定发布路径")
	payload.PackageURL = strings.TrimSuffix(payload.PackageURL, "?bad=1")
	payload.PublishedAt = time.Now().Add(-2 * time.Minute).UTC().Format(time.RFC3339Nano)
	payload.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	verifyFailure(f.envelope(payload), false, "清单已过期")
	if parsed, err := verifyManifest(f.envelope(payload), key, f.config, true); err != nil || parsed.Build != payload.Build {
		t.Fatalf("无法读取旧版远端清单：%v", err)
	}
}

func TestPrepareReleaseRejectsFileLinks(t *testing.T) {
	f := newPlanFixture(t)
	windows := releaseTargets[0]
	f.add(windows)
	manifestPath := filepath.Join(f.dist, filepath.FromSlash(windows.manifestKey()))
	moved := filepath.Join(f.dist, "candidate.json")
	if err := os.Rename(manifestPath, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(moved, manifestPath); err != nil {
		t.Skipf("当前环境无法创建测试链接：%v", err)
	}
	f.wantPlanError("不是有效的发布文件")
}
