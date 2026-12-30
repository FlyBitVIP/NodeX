//go:build linux && !android

package coreadapter

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rogpeppe/go-internal/renameio"
)

const linuxProxySchema = "org.gnome.system.proxy"

type linuxProxyKey struct{ section, name string }

// mode 放在首位。启用时最后切换模式，恢复时先退出 Nodex 的手动模式。
// 认证字符串保留在系统中。HTTPS 使用同一个支持 CONNECT 的 HTTP 代理。
var linuxProxyKeys = [...]linuxProxyKey{
	{"", "mode"},
	{".http", "host"}, {".http", "port"}, {".http", "use-authentication"},
	{".https", "host"}, {".https", "port"},
	{".socks", "host"}, {".socks", "port"},
	{".ftp", "host"}, {".ftp", "port"},
}

type linuxProxyValues [len(linuxProxyKeys)]string

type linuxProxyBackup struct {
	Previous linuxProxyValues `json:"previous"`
	Owned    linuxProxyValues `json:"owned"`
	// GNOME 逐字段写入。仅在启用或恢复尚未完成时允许新、旧字段混合。
	Pending bool `json:"pending,omitempty"`
}

func (b linuxProxyBackup) save(path string) error {
	data, err := json.Marshal(b)
	if err != nil {
		return err
	}
	return renameio.WriteFile(path, data)
}

type linuxProxyCommand func(action string, key linuxProxyKey, value string) (string, error)

var linuxProxyCommandOnce = sync.OnceValue(findLinuxProxyCommand)

func findLinuxProxyCommand() linuxProxyCommand {
	// 找到 GSettings 并不代表桌面使用该协议。KDE 等桌面继续提供普通的本机代理端口。
	gnome := false
	for _, desktop := range strings.Split(os.Getenv("XDG_CURRENT_DESKTOP"), ":") {
		if strings.EqualFold(desktop, "GNOME") {
			gnome = true
		}
	}
	if !gnome || os.Getenv("DBUS_SESSION_BUS_ADDRESS") == "" {
		return nil
	}
	path, err := exec.LookPath("gsettings")
	if err != nil {
		return nil
	}
	command := func(action string, key linuxProxyKey, value string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		args := []string{action, linuxProxySchema + key.section, key.name}
		if action == "set" {
			args = append(args, value)
		}
		output, err := exec.CommandContext(ctx, path, args...).Output()
		return strings.TrimSpace(string(output)), err
	}
	if writable, err := command("writable", linuxProxyKeys[0], ""); err != nil || writable != "true" {
		return nil
	}
	return command
}

func platformSystemProxySupported() bool { return linuxProxyCommandOnce() != nil }

func (e *Engine) setPlatformProxyLocked(enabled bool, port int) error {
	dataDir := e.dataDir
	if !enabled {
		return restoreSystemProxyIfOwned(dataDir)
	}
	if port <= 0 || port > 65535 {
		return failure("SYSTEM_PROXY_PORT_DISABLED", "Mixed 与 HTTP 端口均已禁用，不能开启系统代理", false)
	}
	command := linuxProxyCommandOnce()
	if command == nil {
		return failure("UNSUPPORTED_CAPABILITY", "当前桌面没有可写入的 GNOME 系统代理配置，可直接使用本机代理端口", false)
	}
	if err := enableLinuxProxy(linuxProxyJournal(dataDir), port, command); err != nil {
		return failure("SYSTEM_PROXY_FAILED", err.Error(), true)
	}
	return nil
}

func restoreSystemProxyIfOwned(dataDir string) error {
	path := linuxProxyJournal(dataDir)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	command := linuxProxyCommandOnce()
	if command == nil {
		// 当前会话无法操作 GNOME 代理时保留配置，待下次进入 GNOME 后恢复。
		return nil
	}
	if err := restoreLinuxProxy(path, command); err != nil {
		return failure("SYSTEM_PROXY_RECOVERY_FAILED", err.Error(), true)
	}
	return nil
}

func linuxProxyJournal(dataDir string) string {
	return filepath.Join(dataDir, "linux-proxy-backup.json")
}

func readLinuxProxyValues(command linuxProxyCommand) (linuxProxyValues, error) {
	var result linuxProxyValues
	for index, key := range linuxProxyKeys {
		value, err := command("get", key, "")
		if err != nil || value == "" || len(value) > 4096 || strings.ContainsRune(value, 0) {
			return result, errors.New("无法读取原 GNOME 系统代理")
		}
		result[index] = value
	}
	return result, nil
}

func enableLinuxProxy(path string, port int, command linuxProxyCommand) error {
	if err := restoreLinuxProxy(path, command); err != nil {
		return err
	}
	previous, err := readLinuxProxyValues(command)
	if err != nil {
		return err
	}
	p := strconv.Itoa(port)
	owned := linuxProxyValues{"'manual'", "'127.0.0.1'", p, "false", "'127.0.0.1'", p, "''", "0", "''", "0"}
	for index, key := range linuxProxyKeys {
		if previous[index] == owned[index] {
			continue
		}
		if writable, err := command("writable", key, ""); err != nil || writable != "true" {
			return errors.New("GNOME 系统代理被系统策略锁定，未修改代理设置")
		}
	}
	backup := linuxProxyBackup{Previous: previous, Owned: owned, Pending: true}
	if err := backup.save(path); err != nil {
		return errors.New("无法备份原系统代理，未修改代理设置")
	}
	for step := range linuxProxyKeys {
		index := (step + 1) % len(linuxProxyKeys)
		if previous[index] == owned[index] {
			continue
		}
		if _, err := command("set", linuxProxyKeys[index], owned[index]); err != nil {
			if recoveryErr := restoreLinuxProxy(path, command); recoveryErr != nil {
				return recoveryErr
			}
			return errors.New("GNOME 未能启用代理，已恢复原配置")
		}
	}
	// 部分 dconf 后端会报告写入成功，却因 D-Bus 权限丢弃设置。
	observed, err := readLinuxProxyValues(command)
	if err != nil || observed != owned {
		if recoveryErr := restoreLinuxProxy(path, command); recoveryErr != nil {
			return recoveryErr
		}
		return errors.New("GNOME 未确认代理写入，已恢复原配置")
	}
	backup.Pending = false
	if err := backup.save(path); err != nil {
		if recoveryErr := restoreLinuxProxy(path, command); recoveryErr != nil {
			return recoveryErr
		}
		return errors.New("无法确认 GNOME 系统代理备份，已恢复原配置")
	}
	return nil
}

func restoreLinuxProxy(path string, command linuxProxyCommand) error {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	var backup linuxProxyBackup
	if err != nil || len(raw) > 96<<10 || json.Unmarshal(raw, &backup) != nil {
		return errors.New("无法读取 GNOME 原代理备份")
	}
	for _, values := range []linuxProxyValues{backup.Previous, backup.Owned} {
		for _, value := range values {
			if value == "" || len(value) > 4096 || strings.ContainsRune(value, 0) {
				return errors.New("GNOME 原代理备份无效")
			}
		}
	}
	active, err := readLinuxProxyValues(command)
	if err != nil {
		return err
	}
	// 一个协议的主机、端口及认证开关共同构成端点。用户即使只修改其中一项，
	// 也不能将它与旧配置的其他字段拼接，更不能把手动代理模式一并关闭。
	changed := make(map[string]bool)
	for index, key := range linuxProxyKeys {
		if active[index] != backup.Owned[index] && !(backup.Pending && active[index] == backup.Previous[index]) {
			changed[key.section] = true
			changed[""] = true
		}
	}
	if !backup.Pending {
		// 在首次写回前固定恢复目标。若中途退出，重试可继续恢复部分写入的端点，
		// 并保留已交还用户的整组设置（包括恰好改回原值的单个字段）。
		for index, key := range linuxProxyKeys {
			if changed[key.section] {
				backup.Previous[index] = active[index]
			}
		}
		backup.Pending = true
		if err := backup.save(path); err != nil {
			return errors.New("无法记录 GNOME 系统代理恢复进度，已保留原代理备份")
		}
	}
	for index, key := range linuxProxyKeys {
		if changed[key.section] || active[index] != backup.Owned[index] || active[index] == backup.Previous[index] {
			continue
		}
		if _, err := command("set", key, backup.Previous[index]); err != nil {
			return errors.New("恢复 GNOME 系统代理失败，已保留原代理备份")
		}
		if actual, err := command("get", key, ""); err != nil || actual != backup.Previous[index] {
			return errors.New("GNOME 未确认代理恢复，已保留原代理备份")
		}
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("无法清理 GNOME 代理备份")
	}
	return nil
}
