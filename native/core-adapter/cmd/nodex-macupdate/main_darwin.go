//go:build darwin && !ios

// 只由同一应用包内的普通用户进程拉起。更新应用不复用 TUN 的特权助手。
package main

// #include <libproc.h>
import "C"

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
	"nodex/core-adapter/internal/mactun"
	"nodex/core-adapter/updater"
)

type request struct {
	Directory string
	SHA256    string
	Automatic bool
}

type packageInfo struct {
	Verified                                            bool
	Path, PublisherIdentity, PackageID, Version, SHA256 string
	Size                                                int64
}

var invalid = errors.New("更新包未通过校验，已保留当前版本")

// 安装位置只能由助手自身和父进程的真实路径共同确定。拒绝提权和从其他应用调用。
func originalBundle(parent int) (string, error) {
	exe, err := os.Executable()
	if err != nil || parent < 2 || os.Geteuid() == 0 || os.Getuid() != os.Geteuid() {
		return "", invalid
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return "", invalid
	}
	app := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
	var path [C.PROC_PIDPATHINFO_MAXSIZE]byte
	n := C.proc_pidpath(C.int(parent), unsafe.Pointer(&path[0]), C.uint(len(path)))
	if n <= 0 || filepath.Base(app) != "Nodex.app" ||
		exe != filepath.Join(app, "Contents/MacOS/nodex-updater") ||
		string(path[:n]) != filepath.Join(app, "Contents/MacOS/Nodex") {
		return "", invalid
	}
	if err := verifySignature(app); err != nil {
		return "", errors.New("当前应用签名与发布身份不匹配，无法自动替换")
	}
	return app, nil
}

// 独立复验签名、架构、更新渠道、有效期、版本及整包摘要；不能将调用方给的路径作为更新源。
func verifiedPackage(req request) (packageInfo, error) {
	var result struct {
		OK   bool
		Data packageInfo
	}
	if !filepath.IsAbs(req.Directory) || len(req.SHA256) != 64 {
		return packageInfo{}, invalid
	}
	raw := updater.Handle("updates.prepareInstall", "{}", req.Directory, nil)
	if json.Unmarshal([]byte(raw), &result) != nil || !result.OK {
		return packageInfo{}, invalid
	}
	p := result.Data
	if !p.Verified || p.PackageID != mactun.HostID || p.PublisherIdentity != "nodex-standalone" ||
		!strings.EqualFold(p.SHA256, req.SHA256) ||
		p.Path != filepath.Join(req.Directory, "updates", strings.ToLower(p.SHA256)+".dmg") {
		return packageInfo{}, invalid
	}
	return p, nil
}

// 只有宿主正常清理系统代理与虚拟网卡，并明确提交后才可以切换目录。
// 宿主意外退出、用户提前退出或超时均只清理预备文件。
func waitForExit(input *bufio.Reader, parent int) (bool, bool) {
	line := make(chan string, 1)
	go func() { value, _ := input.ReadString('\n'); line <- value }()
	select {
	case command := <-line:
		if command != "COMMIT\n" && command != "COMMIT_HIDDEN\n" {
			return false, false
		}
		for range 300 {
			if os.Getppid() != parent {
				return true, command == "COMMIT_HIDDEN\n"
			}
			time.Sleep(100 * time.Millisecond)
		}
	case <-time.After(2 * time.Minute):
	}
	return false, false
}

func run() error {
	parent := os.Getppid()
	live, err := originalBundle(parent)
	if err != nil {
		return err
	}
	input := bufio.NewReader(io.LimitReader(os.Stdin, 8192))
	line, err := input.ReadBytes('\n')
	var req request
	if err != nil || json.Unmarshal(line, &req) != nil {
		return invalid
	}
	p, err := verifiedPackage(req)
	if err != nil {
		return err
	}
	cache := filepath.Dir(p.Path)
	// 并发打开两个客户端时，仅允许一个助手进入提交阶段。
	lock, err := os.Open(cache)
	if err != nil {
		return invalid
	}
	defer lock.Close()
	if unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		return errors.New("已有更新正在进行")
	}
	failure := filepath.Join(cache, "mac-install-failed")
	if failed, _ := os.ReadFile(failure); req.Automatic && string(failed) == p.SHA256 {
		return errors.New("上次安装未完成，已保留旧版，请在在线更新页重试")
	}
	dir, err := os.MkdirTemp(filepath.Dir(live), ".nodex-update-")
	if err != nil {
		return errors.New("应用所在目录不可写，请检查安装位置和写入权限")
	}
	defer func() {
		if dir != "" {
			_ = os.RemoveAll(dir)
		}
	}()
	// 在同卷空目录上提前确认交换能力。若文件系统不支持，不应退出当前客户端。
	next := filepath.Join(dir, "Nodex.app")
	probe := filepath.Join(dir, "probe")
	if os.Mkdir(next, 0700) != nil || os.Mkdir(probe, 0700) != nil ||
		unix.RenamexNp(next, probe, unix.RENAME_SWAP) != nil || os.Remove(next) != nil || os.Remove(probe) != nil {
		return errors.New("安装目录不支持安全替换，已保留当前版本")
	}
	current, err := os.Lstat(live)
	if err != nil || !current.IsDir() {
		return invalid
	}
	if err := stagePackage(dir, next, p); err != nil {
		return err
	}
	now, err := os.Lstat(live)
	if err != nil || !os.SameFile(current, now) || os.Getppid() != parent {
		return invalid
	}
	// 在通知宿主退出前就确认可以持久化安装状态。
	marker, err := os.CreateTemp(cache, ".install-")
	if err != nil {
		return invalid
	}
	defer os.Remove(marker.Name())
	_, writeErr := marker.WriteString(p.SHA256)
	if marker.Close() != nil || writeErr != nil {
		return invalid
	}
	if _, err = fmt.Fprintln(os.Stdout, "READY"); err != nil {
		return err
	}
	commit, hidden := waitForExit(input, parent)
	if !commit {
		return nil
	}
	// 记录失败版本，避免回滚后旧程序启动又重复安装。新版本及用户主动重试不受影响。
	start := func(path string) error { return launch(path, hidden) }
	if os.Rename(marker.Name(), failure) != nil {
		_ = start(live)
		return invalid
	}
	keep, err := replaceAndLaunch(live, next, current, start)
	if err == nil {
		_ = os.Remove(failure)
	}
	if keep {
		dir = ""
	}
	return err
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stdout, err)
		os.Exit(1)
	}
}
