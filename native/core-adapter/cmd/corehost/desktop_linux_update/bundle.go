//go:build linux && !android

package main

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const inventoryPath = "resources/nodex-inventory.json"
const maxContent = 1 << 30

var invalidBundle = errors.New("Linux 发行目录内容不符")

type inventory struct {
	Arch  string
	Build int64
	Files map[string]string
}

func checkOwner(info fs.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == uint32(os.Geteuid()) && info.Mode()&(fs.ModeSetuid|fs.ModeSetgid|fs.ModeSticky|0022) == 0
}

// 目录必须完整、由当前用户独占，不能含手动加入的脚本、快捷方式、链接或第三方文件。
// 含额外系统能力的内核文件不能直接替换，以免丢失用户配置。
func checkBundle(root string, build int64) error {
	path := filepath.Join(root, inventoryPath)
	for _, dir := range []string{root, filepath.Join(root, "resources")} {
		stat, err := os.Lstat(dir)
		if err != nil || !stat.IsDir() || !checkOwner(stat) {
			return invalidBundle
		}
	}
	stat, err := os.Lstat(path)
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > 512<<10 {
		return invalidBundle
	}
	data, err := os.ReadFile(path)
	var list inventory
	if err != nil || json.Unmarshal(data, &list) != nil || list.Build != build || list.Arch != runtime.GOARCH {
		return invalidBundle
	}
	executables := map[string]bool{"nodex": true, "resources/nodex-corehost": true, "resources/nodex-updater": true}
	for _, file := range []string{"nodex", "resources/nodex-corehost", "resources/nodex-updater", "resources/app.asar"} {
		if list.Files[file] == "" {
			return invalidBundle
		}
	}
	dirs := map[string]bool{".": true}
	for name := range list.Files {
		if !fs.ValidPath(name) {
			return invalidBundle
		}
		for dir := filepath.Dir(name); dir != "."; dir = filepath.Dir(dir) {
			dirs[dir] = true
		}
	}
	var total int64
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		name, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		stat, err := entry.Info()
		if err != nil || !checkOwner(stat) {
			return invalidBundle
		}
		if entry.IsDir() && dirs[name] {
			return nil
		}
		if !stat.Mode().IsRegular() || stat.Sys().(*syscall.Stat_t).Nlink != 1 {
			return invalidBundle
		}
		if name == inventoryPath {
			return nil
		}
		total += stat.Size()
		if total > maxContent || len(list.Files[name]) != 64 {
			return invalidBundle
		}
		if executables[name] {
			if stat.Mode().Perm()&0100 == 0 {
				return invalidBundle
			}
			if n, err := unix.Lgetxattr(path, "security.capability", nil); n > 0 || err != nil && err != unix.ENODATA && err != unix.ENOTSUP {
				return invalidBundle
			}
		}
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()
		hash := sha256.New()
		if n, err := io.Copy(hash, io.LimitReader(file, stat.Size()+1)); err != nil || n != stat.Size() || hex.EncodeToString(hash.Sum(nil)) != list.Files[name] {
			return invalidBundle
		}
		delete(list.Files, name)
		return nil
	})
	if err != nil || len(list.Files) != 0 {
		return invalidBundle
	}
	return nil
}

func archiveRoot() string {
	if runtime.GOARCH == "amd64" {
		return "Nodex-linux-x64"
	}
	return "Nodex-linux-" + runtime.GOARCH
}

// 共用内核在解包前复验签名、架构、大小和哈希。系统 xz 仅解压数据流，归档路径由 Go 解析。
// staging 是私有空目录，OpenRoot 限制写入范围，再逐一拒绝穿越、重复项、链接、设备和特殊权限。
func unpackTar(input io.Reader, staging string) error {
	output, err := os.OpenRoot(staging)
	if err != nil {
		return err
	}
	defer output.Close()
	archive := tar.NewReader(input)
	var total int64
	for index := 0; index < 4096; index++ {
		header, err := archive.Next()
		if err == io.EOF && index > 0 {
			return nil
		}
		if err != nil {
			return err
		}
		name := strings.TrimSuffix(header.Name, "/")
		if !fs.ValidPath(name) || header.Mode & ^int64(0777) != 0 || header.Mode&0022 != 0 {
			return invalidBundle
		}
		if index == 0 {
			if name != archiveRoot() || header.Typeflag != tar.TypeDir {
				return invalidBundle
			}
			continue
		}
		name, ok := strings.CutPrefix(name, archiveRoot()+"/")
		if !ok || !fs.ValidPath(name) {
			return invalidBundle
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if err := output.Mkdir(name, 0755); err != nil {
				return err
			}
		case tar.TypeReg:
			if header.Size < 0 || header.Size > maxContent-total {
				return invalidBundle
			}
			total += header.Size
			mode := os.FileMode(0644)
			if header.Mode&0100 != 0 {
				mode = 0755
			}
			file, err := output.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(file, archive)
			if err = file.Close(); err != nil || copyErr != nil || n != header.Size {
				return invalidBundle
			}
		default:
			return invalidBundle
		}
	}
	return invalidBundle
}

func extract(file, staging, digest string, size int64) error {
	archive, err := os.Open(file)
	if err != nil {
		return err
	}
	defer archive.Close()
	stat, err := archive.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() != size {
		return invalidBundle
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	decoder := exec.CommandContext(ctx, "/usr/bin/xz", "--decompress", "--stdout", "--memlimit=128MiB")
	decoder.Env = []string{"LC_ALL=C"}
	hash := sha256.New()
	decoder.Stdin = io.TeeReader(io.LimitReader(archive, size+1), hash)
	stream, err := decoder.StdoutPipe()
	if err != nil {
		return err
	}
	if err = decoder.Start(); err != nil {
		return err
	}
	// 包在复验后被替换或修改时，也必须阻止进入安装阶段。统计解压器实际读取的字节。
	limited := &io.LimitedReader{R: stream, N: maxContent + (16 << 20)}
	err = unpackTar(limited, staging)
	if err == nil {
		_, err = io.Copy(io.Discard, limited)
	}
	if err != nil || limited.N == 0 {
		cancel()
	}
	if waitErr := decoder.Wait(); err != nil || waitErr != nil || limited.N == 0 || hex.EncodeToString(hash.Sum(nil)) != digest {
		return invalidBundle
	}
	return nil
}
