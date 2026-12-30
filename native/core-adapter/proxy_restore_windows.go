//go:build windows

package coreadapter

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"

	"golang.org/x/sys/windows/registry"
)

type proxyRegistry interface {
	GetStringValue(string) (string, uint32, error)
	GetIntegerValue(string) (uint64, uint32, error)
	SetStringValue(string, string) error
	SetDWordValue(string, uint32) error
	DeleteValue(string) error
}
type proxyRegistryFactory func() (proxyRegistry, func(), error)

const windowsProxyBackupFile = "system-proxy-backup.json"

// 代理地址用作归属凭据，启用时先写、恢复时最后写。中间任一步失败后都能识别剩余字段。
var proxyFields = [...]string{"ProxyServer", "ProxyOverride", "AutoConfigURL", "ProxyEnable"}

func openProxyRegistry() (proxyRegistry, func(), error) {
	key, err := registry.OpenKey(registry.CURRENT_USER, internetSettings, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return nil, nil, err
	}
	return key, func() { key.Close() }, nil
}

func readProxyValue(settings proxyRegistry, name string) (proxyValue, error) {
	var value proxyValue
	var err error
	if name == "ProxyEnable" {
		value.Kind = "integer"
		value.Integer, _, err = settings.GetIntegerValue(name)
	} else {
		value.Kind = "string"
		value.String, _, err = settings.GetStringValue(name)
	}
	value.Exists = err == nil
	if errors.Is(err, registry.ErrNotExist) {
		err = nil
	}
	return value, err
}

func writeProxyValue(settings proxyRegistry, name string, value proxyValue) error {
	if !value.Exists {
		err := settings.DeleteValue(name)
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return err
	}
	if value.Kind == "integer" {
		return settings.SetDWordValue(name, uint32(value.Integer))
	}
	return settings.SetStringValue(name, value.String)
}

// 仅记录本地端口的快照使用与启用代理时相同的三个固定值恢复其他字段。
func ownedProxyValues(server string) map[string]proxyValue {
	return map[string]proxyValue{
		"ProxyServer":   {Kind: "string", Exists: true, String: server},
		"ProxyOverride": {Kind: "string", Exists: true, String: "<local>"},
		"AutoConfigURL": {Kind: "string"},
		"ProxyEnable":   {Kind: "integer", Exists: true, Integer: 1},
	}
}

func (b proxyBackup) save(dir string) error {
	buf, err := json.Marshal(b)
	if err != nil {
		return err
	}
	return writeCoreState(dir, windowsProxyBackupFile, "系统代理快照", buf)
}

func enableWindowsProxy(dir, server string, open proxyRegistryFactory, notify func() error) error {
	settings, closeKey, err := open()
	if err != nil {
		return failure("SYSTEM_PROXY_FAILED", "读取系统代理失败："+err.Error(), true)
	}
	defer closeKey()
	previous, err := loadProxyBackup(dir)
	if err != nil {
		return err
	}
	if previous != nil {
		// 重复启用同一代理时保留当前连接、PAC 和例外名单。
		if !previous.Restoring && previous.Server == server {
			address, err := readProxyValue(settings, "ProxyServer")
			if err != nil {
				return failure("SYSTEM_PROXY_FAILED", "读取代理地址失败："+err.Error(), true)
			}
			enabled, err := readProxyValue(settings, "ProxyEnable")
			if err != nil {
				return failure("SYSTEM_PROXY_FAILED", "读取代理开关失败："+err.Error(), true)
			}
			if address.String == server && enabled.Integer == 1 {
				return nil
			}
		}
		// 上次恢复、通知未完成或代理端口变更时先收尾，不能用中间状态覆盖原始快照。
		if err := recoverWindowsProxy(dir, settings, previous, notify); err != nil {
			return err
		}
	}
	backup := proxyBackup{Values: map[string]proxyValue{}, Server: server}
	for _, name := range proxyFields {
		value, err := readProxyValue(settings, name)
		if err != nil {
			return failure("SYSTEM_PROXY_FAILED", "读取原系统代理字段失败："+name+"："+err.Error(), true)
		}
		backup.Values[name] = value
	}
	if err := backup.save(dir); err != nil {
		return err
	}
	owned := ownedProxyValues(server)
	for _, name := range proxyFields {
		if owned[name] == backup.Values[name] {
			continue
		}
		if err = writeProxyValue(settings, name, owned[name]); err != nil {
			break
		}
	}
	if err == nil {
		err = notify()
	}
	if err != nil {
		// 包括删除 PAC、通知 WinINet 失败。恢复仍失败时保留快照供退出或下次启动重试。
		if restoreErr := recoverWindowsProxy(dir, settings, &backup, notify); restoreErr != nil {
			return restoreErr
		}
		return failure("SYSTEM_PROXY_FAILED", "启用系统代理失败，已撤销更改："+err.Error(), true)
	}
	return nil
}

func restoreSystemProxyIfOwned(dataDir string) error {
	return restoreProxyBackup(dataDir, openProxyRegistry, notifyProxyChanged)
}

func loadProxyBackup(dataDir string) (*proxyBackup, error) {
	path := filepath.Join(dataDir, windowsProxyBackupFile)
	buf, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, failure("SYSTEM_PROXY_RECOVERY_FAILED", "读取上次系统代理快照失败："+err.Error(), true)
	}
	var backup proxyBackup
	if err := json.Unmarshal(buf, &backup); err != nil {
		return nil, failure("SYSTEM_PROXY_RECOVERY_FAILED", "上次系统代理快照损坏，未改写系统设置", false)
	}
	if err := validateProxyBackup(backup); err != nil {
		return nil, failure("SYSTEM_PROXY_RECOVERY_FAILED", err.Error(), false)
	}
	return &backup, nil
}

func restoreProxyBackup(dataDir string, open proxyRegistryFactory, notify func() error) error {
	backup, err := loadProxyBackup(dataDir)
	if err != nil || backup == nil {
		return err
	}
	settings, closeKey, err := open()
	if err != nil {
		return failure("SYSTEM_PROXY_RECOVERY_FAILED", "读取系统代理设置失败："+err.Error(), true)
	}
	defer closeKey()
	return recoverWindowsProxy(dataDir, settings, backup, notify)
}

func recoverWindowsProxy(dataDir string, settings proxyRegistry, backup *proxyBackup, notify func() error) error {
	if err := restoreProxySnapshot(dataDir, settings, backup); err != nil {
		return failure("SYSTEM_PROXY_RECOVERY_FAILED", "恢复上次系统代理失败："+err.Error(), true)
	}
	if backup.Restoring {
		// 如果上次只差通知，地址可能已恢复，仍须重发通知后才能清理快照。
		if err := notify(); err != nil {
			return err
		}
	}
	if err := os.Remove(filepath.Join(dataDir, windowsProxyBackupFile)); err != nil {
		return failure("SYSTEM_PROXY_RECOVERY_FAILED", "系统代理处理完成，但清理旧快照失败："+err.Error(), true)
	}
	return nil
}

func restoreProxySnapshot(dir string, settings proxyRegistry, backup *proxyBackup) error {
	owned := ownedProxyValues(backup.Server)
	for i := len(proxyFields) - 1; i >= 0; i-- {
		// 地址由其他程序接管时，不能把旧开关或例外名单拼到新代理上。
		server, err := readProxyValue(settings, "ProxyServer")
		if err != nil || server != owned["ProxyServer"] {
			return err
		}
		if !backup.Restoring {
			backup.Restoring = true
			if err := backup.save(dir); err != nil {
				return err
			}
		}
		name := proxyFields[i]
		current, err := readProxyValue(settings, name)
		if err != nil {
			return err
		}
		// 每次重试都重新判断单个字段；外部已改动的 PAC、开关或绕过名单原样保留。
		if current != owned[name] || current == backup.Values[name] {
			continue
		}
		if err := writeProxyValue(settings, name, backup.Values[name]); err != nil {
			return err
		}
	}
	return nil
}

func validateProxyBackup(backup proxyBackup) error {
	host, portText, err := net.SplitHostPort(backup.Server)
	port, portErr := strconv.Atoi(portText)
	if err != nil || portErr != nil || host != "127.0.0.1" || port < 1 || port > 65535 {
		return fmt.Errorf("上次系统代理快照缺少有效的本核心监听地址")
	}
	if len(backup.Values) != 4 {
		return fmt.Errorf("上次系统代理快照不完整，未改写系统设置")
	}
	for _, name := range []string{"ProxyServer", "ProxyOverride", "AutoConfigURL", "ProxyEnable"} {
		value, ok := backup.Values[name]
		kind := "string"
		if name == "ProxyEnable" {
			kind = "integer"
		}
		if !ok || value.Kind != kind || value.Integer > 0xffffffff {
			return fmt.Errorf("上次系统代理快照字段 %s 无效", name)
		}
	}
	return nil
}
