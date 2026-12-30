package updater

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/rogpeppe/go-internal/renameio"
)

const pendingManifestName = "pending-manifest.json"

func safeUpdateDirectory(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

func packagePath(directory string, m Manifest) string {
	// 由已验签的目标平台决定扩展名，不采用下载 URL 中的文件名。
	// 保留系统安装工具需要的文件后缀。
	ext := ".exe"
	switch m.Platform {
	case "android":
		ext = ".apk"
	case "macos":
		ext = ".dmg"
	case "linux":
		ext = ".tar.xz"
	}
	return filepath.Join(directory, strings.ToLower(m.SHA256)+ext)
}

// 下载复用和最终安装独立校验，不能仅信任文件名或之前的下载结果。
func verifyPackage(path string, m Manifest) error {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != m.Size {
		return errors.New("更新文件已变化，必须重新下载")
	}
	file, err := os.Open(path)
	if err != nil {
		return errors.New("无法读取更新包")
	}
	defer file.Close()
	if opened, err := file.Stat(); err != nil || !os.SameFile(info, opened) {
		return errors.New("更新文件已变化，必须重新下载")
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(file, m.Size+1))
	if err != nil || n != m.Size || !strings.EqualFold(hex.EncodeToString(hash.Sum(nil)), m.SHA256) {
		return errors.New("安装前更新包校验失败")
	}
	return nil
}

func publishPackage(directory, target string, manifest Manifest, raw []byte, options Options) (map[string]any, error) {
	// 写完新清单再原子替换，下载中断或校验失败仍可使用原凭据。
	if err := renameio.WriteFile(filepath.Join(directory, pendingManifestName), raw); err != nil {
		return nil, errors.New("无法保存更新验证凭据")
	}
	prunePackages(directory, options, manifest)
	return installInfo(manifest, target), nil
}

func pendingManifest(directory string, options Options) (Manifest, error) {
	path := filepath.Join(directory, pendingManifestName)
	info, err := os.Lstat(path)
	if err != nil || !safeUpdateDirectory(directory) || !info.Mode().IsRegular() || info.Size() > 2<<20 {
		return Manifest{}, errors.New("没有可安装的已验证更新包")
	}
	file, err := os.Open(path)
	if err != nil {
		return Manifest{}, errors.New("没有可安装的已验证更新包")
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, (2<<20)+1))
	if err != nil || len(raw) > 2<<20 {
		return Manifest{}, errors.New("没有可安装的已验证更新包")
	}
	return verify(raw, options, time.Now())
}

var managedUpdateName = regexp.MustCompile(`^(?:[0-9a-f]{64}\.(?:apk|exe|dmg|tar\.xz)|download-[0-9]+\.part|pending-manifest\.json[0-9]+\.tmp)$`)

// 仅在验签成功后回收本程序命名的普通文件。不扫描子目录、不跟随链接。
// 保留新清单及仍可安装的旧清单对应包，并为其他宿主和系统安装器保留一天宽限期。
func prunePackages(directory string, options Options, latest Manifest) {
	if !safeUpdateDirectory(directory) {
		return
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		return
	}
	keep := make(map[string]bool, 2)
	if latest.Build > options.Build {
		keep[filepath.Base(packagePath(directory, latest))] = true
	}
	if pending, err := pendingManifest(directory, options); err == nil && pending.Build > options.Build {
		keep[filepath.Base(packagePath(directory, pending))] = true
	}
	cutoff := time.Now().Add(-24 * time.Hour)
	for _, entry := range entries {
		name := entry.Name()
		if keep[name] || !managedUpdateName.MatchString(name) {
			continue
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(directory, name))
		}
	}
}
