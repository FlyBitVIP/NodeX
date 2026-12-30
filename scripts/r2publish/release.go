package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	maxManifestBytes = 1024 * 1024
	maxArtifactBytes = 1024 * 1024 * 1024
	maxPGPBytes      = 64 * 1024
	androidMIME      = "application/vnd.android.package-archive"
	macOSMIME        = "application/x-apple-diskimage"
	universalAPK     = "releases/nodex-android-universal.apk"
)

type publicConfig struct {
	ManifestBaseURL string
	Channel         string
	PublicKeys      map[string]ed25519.PublicKey
}

type manifest struct {
	SchemaVersion     int    `json:"schemaVersion"`
	Product           string `json:"product"`
	Platform          string `json:"platform"`
	Arch              string `json:"arch"`
	Channel           string `json:"channel"`
	Version           string `json:"version"`
	Build             int64  `json:"build"`
	PackageURL        string `json:"packageUrl"`
	SHA256            string `json:"sha256"`
	Size              int64  `json:"size"`
	PublisherIdentity string `json:"publisherIdentity"`
	PackageID         string `json:"packageId"`
	PublishedAt       string `json:"publishedAt"`
	ExpiresAt         string `json:"expiresAt"`
}

type releaseFile struct {
	Key, Path, ContentType, SHA256, MD5 string
	Size, Build                         int64
	Bytes                               []byte
}

type releasePlan struct {
	Artifacts, Manifests []releaseFile
}

type releaseTarget struct {
	platform, arch, file, contentType string
}

func (target releaseTarget) manifestKey() string {
	return "stable/" + target.platform + "-" + target.arch + ".json"
}

// 上传范围由安装包、分离签名和清单的文件名白名单限定。
var releaseTargets = []releaseTarget{
	{"windows", "amd64", "nodex-windows-amd64-setup.exe", "application/vnd.microsoft.portable-executable"},
	{"android", "amd64", "nodex-android-amd64.apk", androidMIME},
	{"android", "arm64", "nodex-android-arm64.apk", androidMIME},
	{"linux", "amd64", "nodex-linux-amd64.tar.xz", "application/x-xz"},
	{"linux", "arm64", "nodex-linux-arm64.tar.xz", "application/x-xz"},
	{"macos", "amd64", "nodex-macos-amd64.dmg", macOSMIME},
	{"macos", "arm64", "nodex-macos-arm64.dmg", macOSMIME},
}

var (
	publicKeyID  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	versionName  = regexp.MustCompile(`^v[0-9]{4}\.[0-9]{4}\.[0-9]{6}$`)
	sha256Hex    = regexp.MustCompile(`(?i)^[0-9a-f]{64}$`)
	androidCert  = regexp.MustCompile(`(?i)^sha256:[0-9a-f]{64}$`)
	macPublisher = regexp.MustCompile(`^(nodex-standalone|[A-Z0-9]{10})$`)
	macBundleID  = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)
)

func parsePublicConfig(raw []byte) (publicConfig, error) {
	var input struct {
		BaseURL   string            `json:"manifestBaseUrl"`
		LegacyURL string            `json:"manifestUrl"`
		Channel   string            `json:"channel"`
		Keys      map[string]string `json:"publicKeys"`
	}
	decoder := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf"))))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF {
		return publicConfig{}, errors.New("无法读取公开更新配置")
	}
	if input.BaseURL == "" {
		input.BaseURL = "https://updates.nodex.page"
	}
	if input.Channel == "" {
		input.Channel = "stable"
	}
	if input.Channel != "stable" || !cleanHTTPS(input.BaseURL) || input.LegacyURL != "" && !cleanHTTPS(input.LegacyURL) || len(input.Keys) == 0 {
		return publicConfig{}, errors.New("发布需要 stable 渠道、HTTPS 更新地址和可信公钥")
	}
	config := publicConfig{ManifestBaseURL: strings.TrimRight(input.BaseURL, "/"), Channel: input.Channel, PublicKeys: make(map[string]ed25519.PublicKey, len(input.Keys))}
	for id, encoded := range input.Keys {
		key, ok := decodeBase64(encoded)
		if !publicKeyID.MatchString(id) || !ok || len(key) != ed25519.PublicKeySize {
			return publicConfig{}, errors.New("Ed25519 更新公钥格式无效")
		}
		config.PublicKeys[id] = key
	}
	return config, nil
}

func cleanHTTPS(raw string) bool {
	if !strings.HasPrefix(raw, "https://") || strings.ContainsAny(raw, "?#\\") || strings.IndexFunc(raw, unicode.IsSpace) >= 0 {
		return false
	}
	parsed, err := url.Parse(raw)
	return err == nil && parsed.Hostname() != "" && parsed.User == nil
}

func decodeBase64(value string) ([]byte, bool) {
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	return decoded, err == nil && len(decoded) > 0 && base64.StdEncoding.EncodeToString(decoded) == value
}

func verifyManifest(raw []byte, key string, config publicConfig, allowOld bool) (manifest, error) {
	var target releaseTarget
	for _, candidate := range releaseTargets {
		if candidate.manifestKey() == key {
			target = candidate
			break
		}
	}
	if target.file == "" || config.Channel != "stable" || config.ManifestBaseURL == "" {
		return manifest{}, errors.New("只支持固定路径的 stable 发布清单")
	}
	if len(raw) == 0 || len(raw) > maxManifestBytes {
		return manifest{}, fmt.Errorf("%s 的清单大小无效", key)
	}
	var envelope struct {
		KeyID     string `json:"keyId"`
		Payload   string `json:"payload"`
		Signature string `json:"signature"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return manifest{}, fmt.Errorf("%s 的 JSON 清单无法读取", key)
	}
	publicKey := config.PublicKeys[envelope.KeyID]
	if len(publicKey) != ed25519.PublicKeySize {
		return manifest{}, fmt.Errorf("%s 使用了未受信任的签名公钥", key)
	}
	payload, payloadOK := decodeBase64(envelope.Payload)
	signature, signatureOK := decodeBase64(envelope.Signature)
	if !payloadOK || !signatureOK || len(signature) != ed25519.SignatureSize {
		return manifest{}, fmt.Errorf("%s 的签名格式无效", key)
	}
	if !ed25519.Verify(publicKey, payload, signature) {
		return manifest{}, fmt.Errorf("%s 签名验证失败", key)
	}
	var signed manifest
	if err := json.Unmarshal(payload, &signed); err != nil {
		return manifest{}, fmt.Errorf("%s 的签名正文无法读取", key)
	}
	if signed.SchemaVersion != 1 || signed.Product != "nodex" || signed.Channel != config.Channel || signed.Platform != target.platform || signed.Arch != target.arch ||
		!versionName.MatchString(signed.Version) || signed.Build < 2 || signed.Build > 1<<53-1 || signed.Size < 1 || signed.Size > maxArtifactBytes || !sha256Hex.MatchString(signed.SHA256) {
		return manifest{}, fmt.Errorf("%s 的平台、版本或安装包元数据无效", key)
	}
	publishedAt, publishedErr := time.Parse(time.RFC3339Nano, signed.PublishedAt)
	expiresAt, expiresErr := time.Parse(time.RFC3339Nano, signed.ExpiresAt)
	now := time.Now()
	if publishedErr != nil || expiresErr != nil || !expiresAt.After(publishedAt) || publishedAt.After(now.Add(10*time.Minute)) || !allowOld && !expiresAt.After(now) {
		return manifest{}, fmt.Errorf("%s 的清单已过期或发布时间无效", key)
	}
	base := strings.TrimRight(config.ManifestBaseURL, "/") + "/releases/"
	// 远端构建号检查兼容 Linux gzip 清单，本地发布包仅支持 xz 格式。
	legacyLinux := allowOld && target.platform == "linux" && signed.PackageURL == base+strings.TrimSuffix(target.file, ".xz")+".gz"
	if signed.PackageURL != base+target.file && !legacyLinux {
		return manifest{}, fmt.Errorf("%s 的安装包地址与固定发布路径不一致", key)
	}
	if target.platform == "windows" && strings.TrimSpace(signed.PublisherIdentity) == "" ||
		target.platform == "android" && (signed.PackageID != "com.nodex" || !androidCert.MatchString(signed.PublisherIdentity)) ||
		target.platform == "macos" && (!macBundleID.MatchString(signed.PackageID) || !macPublisher.MatchString(signed.PublisherIdentity)) {
		return manifest{}, fmt.Errorf("%s 缺少平台签名身份", key)
	}
	return signed, nil
}

func checkedDirectory(directory string) error {
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("发布目录缺失或使用了链接：%s", directory)
	}
	resolved, err := filepath.EvalSymlinks(directory)
	if err != nil {
		return fmt.Errorf("无法解析发布目录：%s", directory)
	}
	if relative, err := filepath.Rel(directory, resolved); err != nil || relative != "." {
		return fmt.Errorf("发布目录不能通过链接访问：%s", directory)
	}
	return nil
}

func openReleaseFile(dist, key string, limit int64) (*os.File, int64, error) {
	path := filepath.Join(dist, filepath.FromSlash(key))
	entry, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, os.ErrNotExist
	}
	if err != nil || !entry.Mode().IsRegular() || entry.Size() < 1 || entry.Size() > limit {
		return nil, 0, fmt.Errorf("%s 不是有效的发布文件", key)
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, 0, fmt.Errorf("无法读取 %s", key)
	}
	actual, err := file.Stat()
	if err != nil || !os.SameFile(entry, actual) || entry.Size() != actual.Size() {
		file.Close()
		return nil, 0, fmt.Errorf("%s 在校验时发生变化", key)
	}
	return file, actual.Size(), nil
}

func readReleaseFile(dist, key string, limit int64) ([]byte, error) {
	file, size, err := openReleaseFile(dist, key, limit)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, size+1))
	if err != nil || int64(len(raw)) != size {
		return nil, fmt.Errorf("%s 在校验时读取不完整", key)
	}
	return raw, nil
}

func snapshotFile(dist, key, contentType string, raw []byte, build int64) releaseFile {
	sha := sha256.Sum256(raw)
	md5sum := md5.Sum(raw) // S3 Content-MD5 传输校验使用；签名清单始终校验 SHA-256。
	return releaseFile{Key: key, Path: filepath.Join(dist, filepath.FromSlash(key)), ContentType: contentType, SHA256: hex.EncodeToString(sha[:]),
		MD5: base64.StdEncoding.EncodeToString(md5sum[:]), Size: int64(len(raw)), Build: build, Bytes: raw}
}

func hashPackage(dist, key, contentType string, build int64) (releaseFile, error) {
	file, size, err := openReleaseFile(dist, key, maxArtifactBytes)
	if errors.Is(err, os.ErrNotExist) {
		return releaseFile{}, fmt.Errorf("缺少发布文件 %s", key)
	}
	if err != nil {
		return releaseFile{}, err
	}
	defer file.Close()
	// 通用 APK 没有独立的更新清单，文件格式通过 ZIP 文件头校验。
	if key == universalAPK {
		var magic [4]byte
		if _, err := file.ReadAt(magic[:], 0); err != nil || magic != [4]byte{'P', 'K', 3, 4} {
			return releaseFile{}, fmt.Errorf("%s 不是 APK 格式", key)
		}
	}
	sha, md5sum := sha256.New(), md5.New()
	written, err := io.Copy(io.MultiWriter(sha, md5sum), io.LimitReader(file, size+1))
	if err != nil || written != size {
		return releaseFile{}, fmt.Errorf("%s 在校验时读取不完整", key)
	}
	return releaseFile{Key: key, Path: file.Name(), ContentType: contentType, SHA256: hex.EncodeToString(sha.Sum(nil)),
		MD5: base64.StdEncoding.EncodeToString(md5sum.Sum(nil)), Size: size, Build: build}, nil
}

func prepareRelease(dist string, config publicConfig) (releasePlan, error) {
	dist, err := filepath.Abs(dist)
	if err != nil {
		return releasePlan{}, errors.New("无法确定 dist 目录")
	}
	for _, directory := range []string{dist, filepath.Join(dist, "stable"), filepath.Join(dist, "releases")} {
		if err := checkedDirectory(directory); err != nil {
			return releasePlan{}, err
		}
	}

	var plan releasePlan
	signed := make(map[releaseTarget]manifest)
	var android []manifest
	for _, target := range releaseTargets {
		key := target.manifestKey()
		raw, err := readReleaseFile(dist, key, maxManifestBytes)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return releasePlan{}, err
		}
		payload, err := verifyManifest(raw, key, config, false)
		if err != nil {
			return releasePlan{}, err
		}
		signed[target] = payload
		if target.platform == "android" {
			android = append(android, payload)
		}
		plan.Manifests = append(plan.Manifests, snapshotFile(dist, key, "application/json", raw, payload.Build))
	}
	if len(plan.Manifests) == 0 {
		return releasePlan{}, errors.New("dist/stable 中没有可发布的签名清单")
	}
	if len(android) != 0 && (len(android) != 2 || android[0].Build != android[1].Build || android[0].Version != android[1].Version || android[0].PublisherIdentity != android[1].PublisherIdentity) {
		return releasePlan{}, errors.New("Android 必须提供同一版本及签名身份的 ARM64 与 AMD64 清单")
	}
	for _, target := range releaseTargets {
		payload, ok := signed[target]
		if !ok {
			continue
		}
		key := "releases/" + target.file
		item, err := hashPackage(dist, key, target.contentType, payload.Build)
		if err != nil {
			return releasePlan{}, err
		}
		if item.Size != payload.Size || !strings.EqualFold(item.SHA256, payload.SHA256) {
			return releasePlan{}, fmt.Errorf("%s 的大小或 SHA-256 与签名清单不一致", key)
		}
		plan.Artifacts = append(plan.Artifacts, item)
		if target.platform == "linux" {
			key += ".asc"
			raw, err := readReleaseFile(dist, key, maxPGPBytes)
			if errors.Is(err, os.ErrNotExist) {
				return releasePlan{}, fmt.Errorf("缺少发布文件 %s", key)
			}
			if err != nil {
				return releasePlan{}, err
			}
			armor := strings.TrimRightFunc(string(raw), unicode.IsSpace)
			if !strings.HasPrefix(armor, "-----BEGIN PGP SIGNATURE-----") || !strings.HasSuffix(armor, "-----END PGP SIGNATURE-----") {
				return releasePlan{}, fmt.Errorf("%s 的 GPG 分离签名格式无效", key)
			}
			plan.Artifacts = append(plan.Artifacts, snapshotFile(dist, key, "application/pgp-signature", raw, payload.Build))
		}
	}
	if len(android) != 0 {
		item, err := hashPackage(dist, universalAPK, androidMIME, android[0].Build)
		if err != nil {
			return releasePlan{}, err
		}
		plan.Artifacts = append(plan.Artifacts, item)
	}
	return plan, nil
}
