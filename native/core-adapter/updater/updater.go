// Package updater 校验官方签名清单与整包；系统安装权限由各原生宿主处理。
package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"nodex/core-adapter/release"
)

// 更新地址和验签公钥由构建参数 -ldflags 注入，缺少配置时禁用更新。
var ManifestURL = ""
var PublicKeysJSON = "{}"
var Channel = "stable"
var PublicConfigBase64 = ""

const defaultManifestBaseURL = "https://updates.nodex.page"

type Manifest struct {
	SchemaVersion     int       `json:"schemaVersion"`
	Product           string    `json:"product"`
	Channel           string    `json:"channel"`
	Platform          string    `json:"platform"`
	Arch              string    `json:"arch"`
	Version           string    `json:"version"`
	Build             int64     `json:"build"`
	PublishedAt       time.Time `json:"publishedAt"`
	ExpiresAt         time.Time `json:"expiresAt"`
	PackageURL        string    `json:"packageUrl"`
	Size              int64     `json:"size"`
	SHA256            string    `json:"sha256"`
	PublisherIdentity string    `json:"publisherIdentity"`
	PackageID         string    `json:"packageId"`
	Notes             string    `json:"notes"`
}

type envelope struct {
	KeyID     string `json:"keyId"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

type Options struct {
	URL           string
	Keys          map[string]ed25519.PublicKey
	Platform      string
	Arch          string
	Channel       string
	Build         int64
	AllowHTTP     bool // 仅测试构造器可以开启，生产 Handle 不开放此选项。
	Client        *http.Client
	downloadRoute func(string) DownloadRoute
	progress      *downloadProgress
}

// DownloadRoute 只由原生核心根据实际连接提供，前端不能指定代理和下载地址。
type DownloadRoute struct {
	System    bool
	ProxyDial func(context.Context, string, string) (net.Conn, error)
}

var installLock sync.Mutex

func result(data any, err error) string {
	value := map[string]any{"ok": err == nil}
	if err != nil {
		value["error"] = map[string]any{"code": "UPDATE_FAILED", "message": err.Error(), "retryable": false}
	} else {
		value["data"] = data
	}
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func productionOptions() (Options, error) {
	// 通用 APK 的各 ABI 都嵌入同一份公开配置，实际运行的 Go 库决定使用哪个清单。
	return productionOptionsForPlatform(runtime.GOOS, runtime.GOARCH)
}

func productionOptionsForPlatform(platform, arch string) (Options, error) {
	// Go 将 macOS 报告为 darwin，官网发布目录使用 macos。
	if platform == "darwin" {
		platform = "macos"
	}
	manifestURL, keysJSON, channel := ManifestURL, PublicKeysJSON, Channel
	var manifestBaseURL string
	// 构建时只嵌入公开发布配置；Base64 避免不同宿主构建工具对 JSON 引号的转义差异。
	if PublicConfigBase64 != "" {
		var public struct {
			ManifestURL     string            `json:"manifestUrl"`
			ManifestBaseURL string            `json:"manifestBaseUrl"`
			PublicKeys      map[string]string `json:"publicKeys"`
			Channel         string            `json:"channel"`
		}
		raw, err := base64.StdEncoding.DecodeString(PublicConfigBase64)
		if err != nil || json.Unmarshal(raw, &public) != nil {
			return Options{}, errors.New("内置更新配置无效")
		}
		encodedKeys, _ := json.Marshal(public.PublicKeys)
		manifestURL, manifestBaseURL, keysJSON = public.ManifestURL, public.ManifestBaseURL, string(encodedKeys)
		if public.Channel != "" {
			channel = public.Channel
		}
		if manifestURL == "" && manifestBaseURL == "" {
			manifestBaseURL = defaultManifestBaseURL
		}
	}
	if channel == "" {
		return Options{}, errors.New("更新渠道无效")
	}
	if manifestURL == "" && manifestBaseURL != "" {
		var err error
		manifestURL, err = platformManifestURL(manifestBaseURL, channel, platform, arch)
		if err != nil {
			return Options{}, err
		}
	}
	if manifestURL == "" {
		return Options{}, errors.New("尚未配置官方更新地址，当前版本可继续使用")
	}
	if err := checkURL(manifestURL, false); err != nil {
		return Options{}, err
	}
	var raw map[string]string
	if err := json.Unmarshal([]byte(keysJSON), &raw); err != nil {
		return Options{}, errors.New("更新信任配置无效")
	}
	keys := make(map[string]ed25519.PublicKey)
	for name, value := range raw {
		key, err := base64.StdEncoding.DecodeString(value)
		if err != nil || len(key) != ed25519.PublicKeySize {
			return Options{}, errors.New("更新公钥无效")
		}
		keys[name] = key
	}
	if len(keys) == 0 {
		return Options{}, errors.New("尚未配置可信更新公钥")
	}
	return Options{URL: manifestURL, Keys: keys, Platform: platform, Arch: arch, Channel: channel, Build: release.Current.Build}, nil
}

func platformManifestURL(base, channel, platform, arch string) (string, error) {
	if err := checkURL(base, false); err != nil {
		return "", err
	}
	parsed, err := url.Parse(base)
	if err != nil || parsed.ForceQuery || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New("内置更新根地址不能含查询参数或片段")
	}
	if strings.ContainsAny(channel, "/\\?#%") || channel == "." || channel == ".." {
		return "", errors.New("更新渠道无效")
	}
	return parsed.JoinPath(channel, platform+"-"+arch+".json").String(), nil
}

// Handle 不接受前端提供的下载 URL、文件路径、公钥或命令行。
func Handle(method, payload, dataDir string, downloadRoute func(string) DownloadRoute) string {
	options, err := productionOptions()
	if err != nil {
		return result(nil, err)
	}
	installLock.Lock()
	defer installLock.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	switch method {
	case "updates.check":
		manifest, _, err := fetch(ctx, options)
		if err != nil {
			return result(nil, err)
		}
		prunePackages(filepath.Join(dataDir, "updates"), options, manifest)
		return result(map[string]any{
			"verified": true, "available": manifest.Build > options.Build, "version": manifest.Version,
			"build": manifest.Build, "size": manifest.Size, "sha256": manifest.SHA256, "notes": manifest.Notes,
		}, nil)
	case "updates.download":
		id, err := downloadID(payload)
		if err != nil {
			return result(nil, err)
		}
		options.downloadRoute = downloadRoute
		if id != "" {
			options.progress = &downloadProgress{id: id, status: transferStatus{Active: true}}
			activeDownload.Store(options.progress)
			defer activeDownload.Store(nil)
		}
		value, err := download(ctx, options, dataDir)
		return result(value, err)
	case "updates.prepareInstall":
		value, err := prepare(options, dataDir)
		return result(value, err)
	default:
		return result(nil, errors.New("不支持的更新操作"))
	}
}

func normalizedArch(value string) string {
	switch strings.ToLower(value) {
	case "x64", "x86_64", "amd64":
		return "amd64"
	case "arm64", "arm64-v8a", "aarch64":
		return "arm64"
	default:
		return value
	}
}

func checkURL(raw string, allowHTTP bool) error {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "https" && !(allowHTTP && u.Scheme == "http")) {
		return errors.New("更新地址必须是可信 HTTPS 地址")
	}
	return nil
}

func httpClient(options Options) *http.Client {
	client := options.Client
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Minute}
	}
	copy := *client
	copy.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > 5 {
			return errors.New("更新重定向过多")
		}
		return checkURL(req.URL.String(), options.AllowHTTP)
	}
	return &copy
}

func verify(raw []byte, options Options, now time.Time) (Manifest, error) {
	var outer envelope
	if err := json.Unmarshal(raw, &outer); err != nil {
		return Manifest{}, errors.New("更新清单格式无效")
	}
	key, exists := options.Keys[outer.KeyID]
	if !exists || len(key) != ed25519.PublicKeySize {
		return Manifest{}, errors.New("更新签名公钥不受信任")
	}
	payload, err := base64.StdEncoding.DecodeString(outer.Payload)
	if err != nil || len(payload) > 1<<20 {
		return Manifest{}, errors.New("更新清单内容无效")
	}
	signature, err := base64.StdEncoding.DecodeString(outer.Signature)
	if err != nil || !ed25519.Verify(key, payload, signature) {
		return Manifest{}, errors.New("更新清单签名验证失败")
	}
	var manifest Manifest
	if err = json.Unmarshal(payload, &manifest); err != nil {
		return Manifest{}, errors.New("更新清单字段无效")
	}
	if manifest.SchemaVersion != 1 || manifest.Product != "nodex" || manifest.Channel != options.Channel || manifest.Platform != options.Platform || normalizedArch(manifest.Arch) != normalizedArch(options.Arch) {
		return Manifest{}, errors.New("更新清单与当前产品、平台、架构或渠道不匹配")
	}
	if manifest.Platform == "macos" {
		if err = ValidateMacOSReleaseIdentity(manifest.PublisherIdentity, manifest.PackageID); err != nil {
			return Manifest{}, err
		}
	}
	if manifest.Build < options.Build || manifest.Version == "" {
		return Manifest{}, errors.New("更新构建号无效或低于已安装版本")
	}
	if !manifest.ExpiresAt.After(now) || manifest.PublishedAt.After(now.Add(10*time.Minute)) || !manifest.ExpiresAt.After(manifest.PublishedAt) {
		return Manifest{}, errors.New("更新清单已过期或系统时间异常")
	}
	if manifest.Size <= 0 || manifest.Size > 1<<30 || len(manifest.SHA256) != 64 {
		return Manifest{}, errors.New("更新包大小或校验和无效")
	}
	if _, err = hex.DecodeString(manifest.SHA256); err != nil {
		return Manifest{}, errors.New("更新包校验和无效")
	}
	if err = checkURL(manifest.PackageURL, options.AllowHTTP); err != nil {
		return Manifest{}, err
	}
	return manifest, nil
}

var macOSTeamID = regexp.MustCompile(`^[A-Z0-9]{10}$`)
var macOSBundleID = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)

// macOS 发布者标识支持独立签名身份和 Apple Team ID。
func ValidateMacOSReleaseIdentity(publisher, bundleID string) error {
	if publisher != "nodex-standalone" && !macOSTeamID.MatchString(publisher) {
		return errors.New("macOS 更新清单缺少有效的发布者标识")
	}
	if !macOSBundleID.MatchString(bundleID) {
		return errors.New("macOS 更新清单需要有效的应用 Bundle ID")
	}
	return nil
}

func fetch(ctx context.Context, options Options) (Manifest, []byte, error) {
	if err := checkURL(options.URL, options.AllowHTTP); err != nil {
		return Manifest{}, nil, err
	}
	request, err := newUpdateRequest(ctx, options.URL)
	if err != nil {
		return Manifest{}, nil, errors.New("无法创建更新请求")
	}
	response, err := httpClient(options).Do(request)
	if err != nil {
		return Manifest{}, nil, errors.New("无法连接更新服务器，请稍后重试")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return Manifest{}, nil, fmt.Errorf("更新服务器返回 HTTP %d", response.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
	if err != nil || len(raw) > 2<<20 {
		return Manifest{}, nil, errors.New("更新清单读取失败或超出限制")
	}
	manifest, err := verify(raw, options, time.Now())
	return manifest, raw, err
}

func newUpdateRequest(ctx context.Context, address string) (*http.Request, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	// 发布会覆盖固定路径，清单和安装包都需要先向服务器重新校验缓存。
	request.Header.Set("Cache-Control", "no-cache, no-store")
	request.Header.Set("Pragma", "no-cache")
	return request, nil
}

func download(ctx context.Context, options Options, dataDir string) (map[string]any, error) {
	manifest, raw, err := fetch(ctx, options)
	if err != nil {
		return nil, err
	}
	if manifest.Build <= options.Build {
		return nil, errors.New("当前没有可安装的新版本")
	}
	directory := filepath.Join(dataDir, "updates")
	if err = os.MkdirAll(directory, 0700); err != nil {
		return nil, errors.New("无法创建更新暂存目录")
	}
	if !safeUpdateDirectory(directory) {
		return nil, errors.New("更新暂存目录不安全")
	}
	target := packagePath(directory, manifest)
	// 每次先拉取、验证最新清单。只有大小和完整 SHA-256 均通过，才省去包体下载。
	if verifyPackage(target, manifest) == nil {
		return publishPackage(directory, target, manifest, raw, options)
	}
	route := DownloadRoute{}
	if options.downloadRoute != nil {
		route = options.downloadRoute(manifest.PackageURL)
	}
	direct := packageHTTPClient(options, route.System, nil)
	client, routeName := direct, "direct"
	if route.System {
		routeName = "system"
	} else if route.ProxyDial != nil {
		client, routeName = packageHTTPClient(options, false, route.ProxyDial), "proxy"
	}
	var temporary string
	for attempt := 0; ; attempt++ {
		if options.progress != nil {
			options.progress.startAttempt(routeName, manifest.Size)
		}
		var retry bool
		attemptCtx := ctx
		var cancelAttempt context.CancelFunc
		if deadline, bounded := ctx.Deadline(); routeName == "proxy" && bounded {
			// 包下载共用同一截止时间，代理尝试最多使用剩余预算的三分之二。
			attemptCtx, cancelAttempt = context.WithTimeout(ctx, time.Until(deadline)*2/3)
		}
		temporary, retry, err = downloadPackage(attemptCtx, client, manifest, directory, routeName, options.progress)
		if cancelAttempt != nil {
			cancelAttempt()
		}
		if err == nil {
			break
		}
		// 重试复用同一截止时间和已验签清单，确保两次请求对应同一个安装包。
		if attempt == 1 || !retry || ctx.Err() != nil {
			return nil, err
		}
		if routeName == "proxy" {
			client, routeName = direct, "direct"
		}
	}
	defer os.Remove(temporary)
	if err = os.Rename(temporary, target); err != nil {
		return nil, errors.New("无法保存已验证更新包")
	}
	return publishPackage(directory, target, manifest, raw, options)
}

func packageHTTPClient(options Options, system bool, proxyDial func(context.Context, string, string) (net.Conn, error)) *http.Client {
	if system || options.Client != nil && proxyDial == nil {
		return httpClient(options)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DisableKeepAlives = true
	if proxyDial != nil {
		transport.DialContext = proxyDial
		transport.ResponseHeaderTimeout = 15 * time.Second
	}
	options.Client = &http.Client{Transport: transport, Timeout: 2 * time.Minute}
	return httpClient(options)
}

func downloadPackage(ctx context.Context, client *http.Client, manifest Manifest, directory, route string, progress *downloadProgress) (path string, retry bool, err error) {
	request, err := newUpdateRequest(ctx, manifest.PackageURL)
	if err != nil {
		return "", false, errors.New("无法创建更新包请求")
	}
	response, err := client.Do(request)
	if err != nil {
		return "", true, downloadTransferError(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", route == "proxy", fmt.Errorf("更新包服务器返回 HTTP %d", response.StatusCode)
	}
	file, err := os.CreateTemp(directory, "download-*.part")
	if err != nil {
		return "", false, errors.New("无法写入更新包，请检查暂存目录权限和磁盘空间")
	}
	temporary := file.Name()
	defer func() {
		if err != nil {
			_ = os.Remove(temporary)
		}
	}()
	hash := sha256.New()
	writer := io.MultiWriter(file, hash)
	if progress != nil {
		writer = io.MultiWriter(file, hash, progress)
	}
	written, copyErr := io.Copy(writer, io.LimitReader(response.Body, manifest.Size+1))
	matches := written == manifest.Size && strings.EqualFold(hex.EncodeToString(hash.Sum(nil)), manifest.SHA256)
	var syncErr error
	if copyErr == nil && matches {
		syncErr = file.Sync()
	}
	closeErr := file.Close()
	var diskErr *os.PathError
	if errors.As(copyErr, &diskErr) || errors.Is(copyErr, io.ErrShortWrite) || syncErr != nil || closeErr != nil {
		return "", false, errors.New("写入更新包失败，请检查暂存目录权限和磁盘空间")
	}
	if copyErr != nil {
		return "", true, downloadTransferError(copyErr)
	}
	if written != manifest.Size {
		return "", true, fmt.Errorf("更新包大小与签名清单不符（预期 %d 字节，收到 %d 字节），已保留当前版本", manifest.Size, written)
	}
	if !matches {
		return "", true, errors.New("更新包 SHA-256 与签名清单不符，已保留当前版本")
	}
	return temporary, false, nil
}

func downloadTransferError(err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.New("更新包下载超时，已保留当前版本")
	}
	return errors.New("更新包传输中断，已保留当前版本")
}

func installInfo(manifest Manifest, path string) map[string]any {
	return map[string]any{"verified": true, "path": path, "packageId": manifest.PackageID, "publisherIdentity": manifest.PublisherIdentity, "sha256": manifest.SHA256, "version": manifest.Version, "build": manifest.Build, "size": manifest.Size}
}

func prepare(options Options, dataDir string) (map[string]any, error) {
	directory := filepath.Join(dataDir, "updates")
	manifest, err := pendingManifest(directory, options)
	if err != nil {
		return nil, err
	}
	if manifest.Build <= options.Build {
		return nil, errors.New("拒绝重复安装或降级")
	}
	path := packagePath(directory, manifest)
	if err := verifyPackage(path, manifest); err != nil {
		return nil, err
	}
	return installInfo(manifest, path), nil
}
