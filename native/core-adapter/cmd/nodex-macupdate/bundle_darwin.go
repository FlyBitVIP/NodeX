//go:build darwin && !ios

package main

import (
	"context"
	"crypto/sha256"
	"debug/macho"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	"nodex/core-adapter/internal/mactun"
)

// 仅调用系统工具，参数逐项传递，不经 shell。控制每个阶段的等待时间。
func tool(timeout time.Duration, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = 3 * time.Second
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

func verifySignature(app string) error {
	_, err := tool(time.Minute, "/usr/bin/codesign", "--verify", "--strict", "--deep", "-R="+mactun.HostRequirement(), app)
	return err
}

func verifyBundle(app, version string) error {
	info, err := os.Lstat(app)
	if err != nil || !info.IsDir() || verifySignature(app) != nil {
		return invalid
	}
	// Apple 版本号的每段会移除前导零，如 v2026.1227.064951 对应 2026.1227.64951。
	parts := strings.Split(strings.TrimPrefix(version, "v"), ".")
	if len(parts) != 3 {
		return invalid
	}
	for i, part := range parts {
		v, err := strconv.ParseUint(part, 10, 32)
		if err != nil {
			return invalid
		}
		parts[i] = strconv.FormatUint(v, 10)
	}
	plist := filepath.Join(app, "Contents/Info.plist")
	for key, want := range map[string]string{
		"CFBundleShortVersionString": strings.Join(parts, "."),
		"CFBundleIdentifier":         mactun.HostID,
		"CFBundleExecutable":         "Nodex",
	} {
		actual, err := tool(5*time.Second, "/usr/bin/plutil", "-extract", key, "raw", "-o", "-", plist)
		if err != nil || actual != want {
			return invalid
		}
	}
	exe := filepath.Join(app, "Contents/MacOS/Nodex")
	stat, err := os.Lstat(exe)
	if err != nil || !stat.Mode().IsRegular() || stat.Mode()&0111 == 0 {
		return invalid
	}
	binary, err := macho.Open(exe)
	if err != nil {
		return invalid
	}
	defer binary.Close()
	if (runtime.GOARCH == "arm64" && binary.Cpu != macho.CpuArm64) ||
		(runtime.GOARCH == "amd64" && binary.Cpu != macho.CpuAmd64) {
		return invalid
	}
	return nil
}

// 把签名清单对应的 DMG 固化在当前用户的私有目录，消除验签后缓存被替换的时间窗口。
func privateImage(image string, p packageInfo) error {
	src, err := os.Open(p.Path)
	if err != nil {
		return invalid
	}
	defer src.Close()
	dst, err := os.OpenFile(image, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("无法暂存安装映像，请检查磁盘可用空间")
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, h), io.LimitReader(src, p.Size+1))
	closeErr := dst.Close()
	if err != nil || closeErr != nil || n != p.Size || !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), p.SHA256) {
		return invalid
	}
	return nil
}

func stagePackage(dir, next string, p packageInfo) error {
	image := filepath.Join(dir, "verified.dmg")
	if err := privateImage(image, p); err != nil {
		return err
	}
	defer os.Remove(image)
	// 挂载点独立于待清理的目录。即使卸载失败，也不会递归删除任何挂载内容。
	mount, err := os.MkdirTemp("", "nodex-mount-")
	if err != nil {
		return invalid
	}
	defer os.Remove(mount)
	defer func() {
		if _, err := tool(20*time.Second, "/usr/bin/hdiutil", "detach", mount); err != nil {
			_, _ = tool(20*time.Second, "/usr/bin/hdiutil", "detach", mount, "-force")
		}
	}()
	if _, err := tool(time.Minute, "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, image); err != nil {
		return errors.New("无法加载更新映像，已保留当前版本")
	}
	// 只复制包内的应用本身，忽略安装界面中的 Applications 链接。
	source := filepath.Join(mount, "Nodex.app")
	if info, err := os.Lstat(source); err != nil || !info.IsDir() {
		return invalid
	}
	if _, err := tool(2*time.Minute, "/usr/bin/ditto", source, next); err != nil {
		return errors.New("无法暂存新版本，请检查磁盘可用空间")
	}
	return verifyBundle(next, p.Version)
}

// 两个目录在同一卷上，交换时正式路径始终存在。若系统拒绝启动新版，原子换回旧版。
// 若回滚本身也失败，必须保留暂存目录中的旧应用，不能按普通失败清除它。
func replaceAndLaunch(live, next string, original os.FileInfo, start func(string) error) (keep bool, err error) {
	now, err := os.Lstat(live)
	if err != nil || !os.SameFile(original, now) {
		return false, invalid
	}
	if err := unix.RenamexNp(live, next, unix.RENAME_SWAP); err != nil {
		_ = start(live)
		return false, err
	}
	if err := start(live); err != nil {
		// 进程运行期间交换资源会影响已加载的应用，原包需保留以供恢复。
		if errors.Is(err, unconfirmed) {
			return true, err
		}
		if rollback := unix.RenamexNp(live, next, unix.RENAME_SWAP); rollback != nil {
			return true, rollback
		}
		_ = start(live)
		return false, err
	}
	return false, nil
}
