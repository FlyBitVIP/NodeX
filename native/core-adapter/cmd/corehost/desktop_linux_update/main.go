//go:build linux && !android

package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/rogpeppe/go-internal/renameio"
	"golang.org/x/sys/unix"

	"nodex/core-adapter/release"
	"nodex/core-adapter/updater"
)

// 由发行脚本从 OpenPGP 发布身份注入，开发版无更新权限。更新包的真实性由 Ed25519 签名清单保证。
var publisher string

type request struct {
	Directory string
	SHA256    string
	Automatic bool
}

type update struct {
	Verified          bool
	PublisherIdentity string
	PackageID         string
	SHA256            string
	Path              string
	Build             int64
	Size              int64
}

// 助手独立读取签名凭据，不信任调用参数中的目标路径、URL 或待执行命令。
func verifiedUpdate(input request) (update, error) {
	var reply struct {
		OK   bool
		Data update
	}
	if len(publisher) != 40 || !filepath.IsAbs(input.Directory) || len(input.SHA256) != 64 {
		return update{}, invalidBundle
	}
	raw := updater.Handle("updates.prepareInstall", "{}", input.Directory, nil)
	if err := json.Unmarshal([]byte(raw), &reply); err != nil {
		return update{}, err
	}
	candidate := reply.Data
	candidate.SHA256 = strings.ToLower(candidate.SHA256)
	if !reply.OK || !candidate.Verified || candidate.PublisherIdentity != publisher || candidate.PackageID != "" ||
		candidate.Build <= release.Current.Build || !strings.EqualFold(candidate.SHA256, input.SHA256) ||
		candidate.Path != filepath.Join(input.Directory, "updates", candidate.SHA256+".tar.xz") {
		return update{}, invalidBundle
	}
	return candidate, nil
}

func currentRoot(parent int) (string, error) {
	binary, err := os.Executable()
	if err != nil {
		return "", err
	}
	root := filepath.Dir(filepath.Dir(binary))
	home, homeErr := os.UserHomeDir()
	homeInfo, homeInfoErr := os.Stat(home)
	rootInfo, rootErr := os.Stat(root)
	host, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", parent))
	if err != nil || homeErr != nil || homeInfoErr != nil || rootErr != nil || os.Geteuid() == 0 || root == "/" || os.SameFile(rootInfo, homeInfo) ||
		binary != filepath.Join(root, "resources", "nodex-updater") || host != filepath.Join(root, "nodex") {
		return "", invalidBundle
	}
	if info, err := os.Stat(filepath.Dir(root)); err != nil || !checkOwner(info) {
		return "", invalidBundle
	}
	return root, checkBundle(root, release.Current.Build)
}

func launch(root string, timeout time.Duration) error {
	// 使用随机名称的 Linux 抽象套接字等待新宿主回执，不依赖 Electron 保留附加文件描述符。
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return err
	}
	name := "nodex-ready-" + hex.EncodeToString(token)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: "@" + name, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	cmd := exec.Command(filepath.Join(root, "nodex"))
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "NODEX_UPDATE_READY="+name)
	if err = cmd.Start(); err != nil {
		return err
	}
	ready := make(chan bool, 1)
	go func() {
		conn, err := listener.AcceptUnix()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		var signal [6]byte
		_, err = io.ReadFull(conn, signal[:])
		ready <- err == nil && string(signal[:]) == "ready\n"
	}()
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case ok := <-ready:
		if ok {
			return nil
		}
	case <-done:
		return errors.New("新版启动失败")
	case <-timer.C:
	}
	_ = cmd.Process.Signal(unix.SIGTERM)
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		_ = cmd.Process.Kill()
		<-done
	}
	return errors.New("新版未能确认启动")
}

func exchange(first, second string) error {
	// 同一文件系统内原子交换目录，交换失败时保留当前版本。
	return unix.Renameat2(unix.AT_FDCWD, first, unix.AT_FDCWD, second, unix.RENAME_EXCHANGE)
}

// 只有确认交换成功且新版能启动后才回收旧目录。遇到额外文件、内容变更或交换异常时保留备份。
func replace(root, staged string, oldBuild int64, candidate update, marker string, start func(string, time.Duration) error) error {
	// 预先原子记录正在安装的摘要。启动成功才清除，回滚或意外中断时阻止同一版本反复重装。
	if err := renameio.WriteFile(marker, []byte(candidate.SHA256)); err != nil {
		return err
	}
	// 网络清理与进程退出期间安装目录可能变化，故提交前再次验证。
	if err := checkBundle(root, oldBuild); err != nil {
		return err
	}
	if err := checkBundle(staged, candidate.Build); err != nil {
		return err
	}
	if err := exchange(root, staged); err != nil {
		return err
	}
	if err := start(root, 60*time.Second); err != nil {
		if restoreErr := exchange(root, staged); restoreErr != nil {
			return restoreErr
		}
		return err
	}
	_ = os.Remove(marker)
	if checkBundle(staged, oldBuild) == nil {
		_ = os.RemoveAll(staged)
	}
	return nil
}

func run() error {
	parent := os.Getppid()
	input := bufio.NewReader(io.LimitReader(os.Stdin, 16384))
	line, err := input.ReadBytes('\n')
	var req request
	if err != nil || json.Unmarshal(line, &req) != nil {
		return invalidBundle
	}
	candidate, err := verifiedUpdate(req)
	if err != nil {
		return err
	}
	marker := filepath.Join(req.Directory, "updates", "linux-failed-package")
	if info, err := os.Lstat(marker); err == nil {
		if !info.Mode().IsRegular() || info.Size() != 64 {
			return invalidBundle
		}
		prior, err := os.ReadFile(marker)
		if err != nil {
			return err
		}
		if req.Automatic && string(prior) == candidate.SHA256 {
			fmt.Println("rollback")
			return nil
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	root, err := currentRoot(parent)
	if err != nil {
		return err
	}
	work, err := os.MkdirTemp(filepath.Dir(root), ".nodex-update-")
	if err != nil {
		return err
	}
	staged := filepath.Join(work, "bundle")
	temporary := true
	defer func() {
		// 交换失败时暂存目录可能包含唯一可用的旧版本。
		if temporary {
			_ = os.RemoveAll(work)
		} else {
			_ = os.Remove(work)
		}
	}()
	if err = os.Mkdir(staged, 0755); err != nil {
		return err
	}
	if err = extract(candidate.Path, staged, candidate.SHA256, candidate.Size); err != nil {
		return err
	}
	if err = checkBundle(staged, candidate.Build); err != nil {
		return err
	}
	// 在同卷空目录上确认原子交换可用，避免宿主退出后才发现文件系统不支持。
	probe := filepath.Join(work, "check")
	if err = os.Mkdir(probe, 0700); err != nil {
		return err
	}
	if err = exchange(staged, probe); err != nil {
		return err
	}
	if err = os.Remove(staged); err != nil {
		return err
	}
	staged = probe
	// 旧宿主在完成上述预检后才关停网络。EOF、用户取消和内核清理失败均丢弃临时包。
	fmt.Println("ready")
	answer, err := input.ReadString('\n')
	if err != nil || answer != "commit\n" {
		return invalidBundle
	}
	until := time.Now().Add(45 * time.Second)
	for os.Getppid() == parent {
		if time.Now().After(until) {
			return errors.New("等待原宿主退出超时")
		}
		time.Sleep(100 * time.Millisecond)
	}
	temporary = false
	err = replace(root, staged, release.Current.Build, candidate, marker, launch)
	if err != nil && checkBundle(root, release.Current.Build) == nil {
		if checkBundle(staged, candidate.Build) == nil {
			_ = os.RemoveAll(staged)
		}
		previous := exec.Command(filepath.Join(root, "nodex"))
		previous.Dir = root
		_ = previous.Start()
	}
	return err
}

func main() {
	if err := run(); err != nil {
		os.Exit(1)
	}
}
