package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func TestR2ConfigChecksFieldsWithoutEchoingValues(t *testing.T) {
	raw := []byte("account_id: '0123456789ABCDEF0123456789ABCDEF'\nbucket: nodex-fixture\n" +
		"access_key_id: fixture-id\nsecret_access_key: fixture-sensitive-value\nsession_token: fixture-session\n")
	config, err := parseR2Config(raw)
	if err != nil {
		t.Fatal(err)
	}
	if config.endpoint != "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com" ||
		config.bucket != "nodex-fixture" || config.sessionToken != "fixture-session" {
		t.Fatal("R2 端点、存储桶或会话令牌未正确读取")
	}
	for _, tail := range []string{
		"secret_access_key: [fixture-hidden-value",
		"secret_access_key: fixture-hidden-value\n",
		"fixture-hidden-value: unexpected\n",
		"---\nsecret_access_key: fixture-hidden-value\n",
	} {
		_, err := parseR2Config(append(append([]byte(nil), raw...), tail...))
		if err == nil || strings.Contains(err.Error(), "fixture-hidden-value") || strings.Contains(err.Error(), "fixture-sensitive-value") {
			t.Fatal("配置错误没有被正确拒绝或脱敏")
		}
	}
}

func r2FixtureFile(key, contentType string, raw []byte, build int64) releaseFile {
	sum := sha256.Sum256(raw)
	md5sum := md5.Sum(raw)
	return releaseFile{
		Key: key, ContentType: contentType, Bytes: raw, Build: build, Size: int64(len(raw)),
		SHA256: hex.EncodeToString(sum[:]), MD5: base64.StdEncoding.EncodeToString(md5sum[:]),
	}
}

func r2SignedFixture(t *testing.T) (releasePlan, publicConfig, func(int64) releaseFile) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	config := publicConfig{ManifestBaseURL: "https://updates.nodex.page", Channel: "stable", PublicKeys: map[string]ed25519.PublicKey{"fixture": public}}
	raw := []byte("test Windows installer")
	artifact := r2FixtureFile("releases/nodex-windows-amd64-setup.exe", "application/vnd.microsoft.portable-executable", raw, 10)
	artifact.Path = filepath.Join(t.TempDir(), "nodex-windows-amd64-setup.exe")
	if err := os.WriteFile(artifact.Path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	artifact.Bytes = nil
	now := time.Now().UTC().Truncate(time.Second)
	signed := func(build int64) releaseFile {
		payload, err := json.Marshal(manifest{
			SchemaVersion: 1, Product: "nodex", Platform: "windows", Arch: "amd64", Channel: "stable",
			Version: "v2026.1123.184929", Build: build, PackageURL: config.ManifestBaseURL + "/" + artifact.Key,
			Size: artifact.Size, SHA256: artifact.SHA256, PublisherIdentity: "Nodex",
			PublishedAt: now.Add(-time.Minute).Format(time.RFC3339), ExpiresAt: now.Add(time.Hour).Format(time.RFC3339),
		})
		if err != nil {
			t.Fatal(err)
		}
		envelope, err := json.Marshal(map[string]any{"keyId": "fixture", "payload": payload, "signature": ed25519.Sign(private, payload)})
		if err != nil {
			t.Fatal(err)
		}
		return r2FixtureFile("stable/windows-amd64.json", "application/json", envelope, build)
	}
	return releasePlan{Artifacts: []releaseFile{artifact}, Manifests: []releaseFile{signed(10)}}, config, signed
}

type r2FixtureBucket struct {
	mu           sync.Mutex
	objects      map[string]releaseFile
	putKeys      []string
	failCode     int
	checkFailure bool
}

func (bucket *r2FixtureBucket) writes() []string {
	bucket.mu.Lock()
	defer bucket.mu.Unlock()
	return slices.Clone(bucket.putKeys)
}

func (bucket *r2FixtureBucket) serve(t *testing.T) *s3.Client {
	t.Helper()
	if bucket.objects == nil {
		bucket.objects = make(map[string]releaseFile)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bucket.mu.Lock()
		defer bucket.mu.Unlock()
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") || !strings.Contains(auth, "/auto/s3/aws4_request") ||
			r.Header.Get("X-Amz-Security-Token") != "fixture-token" || !strings.HasPrefix(r.URL.Path, "/nodex-fixture/") {
			t.Error("请求没有按 R2 端点路径、auto 区域和静态凭据签名")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		key := strings.TrimPrefix(r.URL.Path, "/nodex-fixture/")
		item, exists := bucket.objects[key]
		etag := `"` + item.SHA256 + `"`
		if r.Method == http.MethodPut {
			if bucket.failCode != 0 {
				w.WriteHeader(bucket.failCode)
				fmt.Fprint(w, "<Error><Code>FixtureFailure</Code><Message>fixture-private-error</Message></Error>")
				return
			}
			raw, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			item = r2FixtureFile(key, r.Header.Get("Content-Type"), raw, 0)
			if r.Header.Get("Content-Md5") != item.MD5 || r.Header.Get("X-Amz-Meta-Sha256") != item.SHA256 ||
				r.Header.Get("Cache-Control") != r2CacheControl ||
				(exists && r.Header.Get("If-Match") != etag) || (!exists && r.Header.Get("If-None-Match") != "*") {
				t.Error("请求缺少正确的文件摘要、缓存设置或条件写入")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			bucket.putKeys = append(bucket.putKeys, key)
			bucket.objects[key] = item
			return
		}
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			if r.Method != http.MethodHead {
				fmt.Fprint(w, "<Error><Code>NoSuchKey</Code></Error>")
			}
			return
		}
		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Length", strconv.FormatInt(item.Size, 10))
		w.Header().Set("Content-Type", item.ContentType)
		w.Header().Set("Cache-Control", r2CacheControl)
		if !bucket.checkFailure {
			w.Header().Set("x-amz-meta-sha256", item.SHA256)
		}
		if r.Method == http.MethodGet {
			_, _ = io.Copy(w, bytes.NewReader(item.Bytes))
		}
	}))
	t.Cleanup(server.Close)
	client := newR2Client(r2Config{endpoint: server.URL, accessKeyID: "fixture-access", secretAccessKey: "fixture-secret", sessionToken: "fixture-token"})
	options := client.Options()
	options.RetryMaxAttempts = 1
	return s3.New(options)
}

func TestPublishR2UsesConditionalUploadsAndSkipsMatchingObjects(t *testing.T) {
	plan, config, signed := r2SignedFixture(t)
	stale := signed(9)
	bucket := r2FixtureBucket{objects: map[string]releaseFile{stale.Key: stale}}
	client := bucket.serve(t)
	silent := func(string, ...any) {}
	updated, skipped, err := publishRelease(t.Context(), client, "nodex-fixture", plan, config, silent)
	if writes := bucket.writes(); err != nil || updated != 2 || skipped != 0 || !reflect.DeepEqual(writes, []string{plan.Artifacts[0].Key, stale.Key}) {
		t.Fatalf("第一次发布：更新 %d，跳过 %d，顺序 %v，错误 %v", updated, skipped, writes, err)
	}
	updated, skipped, err = publishRelease(t.Context(), client, "nodex-fixture", plan, config, silent)
	if err != nil || updated != 0 || skipped != 2 || len(bucket.writes()) != 2 {
		t.Fatalf("重复发布：更新 %d，跳过 %d，错误 %v", updated, skipped, err)
	}
}

func TestPublishR2BlocksManifestsWhenPreconditionsFail(t *testing.T) {
	plan, config, signed := r2SignedFixture(t)
	newer := signed(11)
	for _, tc := range []struct {
		name, expected string
		bucket         *r2FixtureBucket
	}{
		{"higher build", "构建号高于本地", &r2FixtureBucket{objects: map[string]releaseFile{newer.Key: newer}}},
		{"upload failure", "HTTP 503", &r2FixtureBucket{failCode: http.StatusServiceUnavailable}},
		{"concurrent modification", "其他任务改动", &r2FixtureBucket{failCode: http.StatusPreconditionFailed}},
		{"failed remote verification", "存储校验失败", &r2FixtureBucket{checkFailure: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := tc.bucket.serve(t)
			_, _, err := publishRelease(t.Context(), client, "nodex-fixture", plan, config, func(string, ...any) {})
			if err == nil || !strings.Contains(err.Error(), tc.expected) || strings.Contains(err.Error(), "fixture-private-error") {
				t.Fatalf("预期安全的失败提示，实际 %v", err)
			}
			if writes := tc.bucket.writes(); len(writes) > 0 && !(tc.bucket.checkFailure &&
				reflect.DeepEqual(writes, []string{plan.Artifacts[0].Key})) {
				t.Fatalf("失败后仍上传了文件：%v", writes)
			}
		})
	}
}
