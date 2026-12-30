//go:build windows

package coreadapter

import (
	"errors"
	"fmt"
	"golang.org/x/sys/windows/registry"
	"os"
	"path/filepath"
	"strings"
)

const startupRegistryPath = `Software\Microsoft\Windows\CurrentVersion\Run`
const startupRegistryName = "Nodex"

type startupRegistry interface {
	GetStringValue(string) (string, uint32, error)
	SetStringValue(string, string) error
	DeleteValue(string) error
	Close() error
}

var startupExecutable = os.Executable
var startupRegistryFactory = func(write bool) (startupRegistry, error) {
	if write {
		key, _, err := registry.CreateKey(registry.CURRENT_USER, startupRegistryPath, registry.QUERY_VALUE|registry.SET_VALUE)
		return key, err
	}
	return registry.OpenKey(registry.CURRENT_USER, startupRegistryPath, registry.QUERY_VALUE)
}

func startupCommand() (string, string, error) {
	exe, err := startupExecutable()
	if err != nil {
		return "", "", err
	}
	ui := filepath.Join(filepath.Dir(exe), "nodex.exe")
	if strings.EqualFold(filepath.Base(filepath.Dir(exe)), "core") {
		// Windows 自启动项指向安装根目录的启动器，不直接启动界面进程或 corehost。
		ui = filepath.Join(filepath.Dir(filepath.Dir(exe)), "nodex.exe")
	}
	return `"` + ui + `"`, ui, nil
}
func startupGet() (any, error) {
	command, _, err := startupCommand()
	if err != nil {
		return nil, failure("STARTUP_FAILED", err.Error(), true)
	}
	key, err := startupRegistryFactory(false)
	if errors.Is(err, registry.ErrNotExist) {
		return map[string]bool{"supported": true, "enabled": false}, nil
	}
	if err != nil {
		return nil, failure("STARTUP_FAILED", "读取登录启动项失败："+err.Error(), true)
	}
	defer key.Close()
	value, _, err := key.GetStringValue(startupRegistryName)
	if errors.Is(err, registry.ErrNotExist) {
		err = nil
	}
	if err != nil {
		return nil, failure("STARTUP_FAILED", "读取登录启动项失败："+err.Error(), true)
	}
	return map[string]bool{"supported": true, "enabled": strings.EqualFold(strings.TrimSpace(value), command)}, nil
}
func startupSet(enabled bool) (any, error) {
	command, ui, err := startupCommand()
	if err != nil {
		return nil, failure("STARTUP_FAILED", err.Error(), true)
	}
	if enabled {
		info, err := os.Stat(ui)
		if err != nil || !info.Mode().IsRegular() {
			return nil, failure("STARTUP_FAILED", "安装目录未找到 nodex.exe 启动器，不能把 corehost 注册为登录启动程序", false)
		}
	}
	key, err := startupRegistryFactory(true)
	if err != nil {
		return nil, failure("STARTUP_FAILED", "写入登录启动项失败："+err.Error(), true)
	}
	defer key.Close()
	if enabled {
		err = key.SetStringValue(startupRegistryName, command)
	} else {
		value, _, readErr := key.GetStringValue(startupRegistryName)
		if readErr != nil && !errors.Is(readErr, registry.ErrNotExist) {
			err = readErr
		} else if readErr == nil && strings.EqualFold(strings.TrimSpace(value), command) {
			err = key.DeleteValue(startupRegistryName)
		}
	}
	if err != nil {
		return nil, failure("STARTUP_FAILED", fmt.Sprintf("更新登录启动项失败：%v", err), true)
	}
	return map[string]bool{"supported": true, "enabled": enabled}, nil
}
