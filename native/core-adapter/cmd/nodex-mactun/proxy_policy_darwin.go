//go:build darwin && !ios

package main

import (
	"encoding/json"
	"errors"
	"os"

	"github.com/rogpeppe/go-internal/renameio"
)

// 仅包含手动 HTTP(S) 端点和冲突模式的开关。PAC 内容、认证、例外名单、
// SOCKS 地址等字段不离开 SystemConfiguration，也不会在恢复时被旧值覆盖。
// 数字与系统桥接层的 JSON 解码结果统一为 float64。
type proxyFields map[string]any
type proxyServices map[string]proxyFields // 以稳定的 SCNetworkService ID 区分各个网络服务

func localProxy(port uint16) proxyFields {
	return proxyFields{
		"HTTPEnable": 1.0, "HTTPProxy": "127.0.0.1", "HTTPPort": float64(port),
		"HTTPSEnable": 1.0, "HTTPSProxy": "127.0.0.1", "HTTPSPort": float64(port),
		"ProxyAutoConfigEnable": 0.0, "ProxyAutoDiscoveryEnable": 0.0, "SOCKSEnable": 0.0,
	}
}

// 偏好设置中的开关经 Foundation 序列化后，可能是布尔值或数值。
// 只在比较所有权时归一化，备份和恢复始终沿用原始类型。
func sameProxySwitch(current, owned any) bool {
	if flag, ok := current.(bool); ok {
		return flag && owned == 1.0 || !flag && owned == 0.0
	}
	return current == owned
}

// 端口、地址和启用状态共同标识代理端点。用户单独修改端口时保留整个端点。
// 接管期间其他软件切换了代理模式时，不恢复旧的 PAC 或 SOCKS 模式。
func restoreProxyFields(previous, current, owned proxyFields) proxyFields {
	patch := make(proxyFields)
	modeChanged := false
	for _, protocol := range []string{"HTTP", "HTTPS"} {
		enable, host, port := protocol+"Enable", protocol+"Proxy", protocol+"Port"
		if !sameProxySwitch(current[enable], owned[enable]) || current[host] != owned[host] || current[port] != owned[port] {
			modeChanged = true
			continue
		}
		// 原本不存在的键编码为 null，原生层据此移除临时字段。
		patch[enable], patch[host], patch[port] = previous[enable], previous[host], previous[port]
	}
	modes := [...]string{"ProxyAutoConfigEnable", "ProxyAutoDiscoveryEnable", "SOCKSEnable"}
	for _, key := range modes {
		if !sameProxySwitch(current[key], owned[key]) {
			modeChanged = true
		}
	}
	if !modeChanged {
		for _, key := range modes {
			patch[key] = previous[key]
		}
	}
	return patch
}

type proxyBackup struct {
	Port     uint16
	Previous proxyServices
}

// update 持有系统偏好设置锁，在同一事务内读取、修改和提交；恢复时也枚举
// 已不在当前网络位置中的服务，避免切换位置后留下失效的本地代理。
type proxySession struct {
	path   string
	update func(restore bool, edit func(proxyServices) (proxyServices, error)) error
}

func (s proxySession) enable(port uint16) error {
	if port == 0 {
		return errors.New("系统代理端口无效")
	}
	if err := s.Close(); err != nil {
		return err
	}
	err := s.update(false, func(current proxyServices) (proxyServices, error) {
		if len(current) == 0 {
			return nil, errors.New("未找到可设置系统代理的 Wi-Fi 或以太网服务")
		}
		data, err := json.Marshal(proxyBackup{Port: port, Previous: current})
		// 固定的 root 目录，renameio 以 0600 写入、同步并原子替换，再提交系统配置。
		if err != nil || renameio.WriteFile(s.path, data) != nil {
			return nil, errors.New("无法备份原系统代理，未修改代理设置")
		}
		patches := make(proxyServices)
		for id := range current {
			patches[id] = localProxy(port)
		}
		return patches, nil
	})
	if err != nil {
		// 配置已提交但 Apply 失败也必须回滚。系统锁已由 update 释放。
		return errors.Join(err, s.Close())
	}
	return nil
}

func (s proxySession) Close() error {
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	var backup proxyBackup
	if err != nil || json.Unmarshal(data, &backup) != nil || backup.Port == 0 || len(backup.Previous) == 0 {
		return errors.New("无法读取原系统代理备份")
	}
	owned := localProxy(backup.Port)
	err = s.update(true, func(current proxyServices) (proxyServices, error) {
		patches := make(proxyServices)
		for id, previous := range backup.Previous {
			if fields, ok := current[id]; ok {
				patches[id] = restoreProxyFields(previous, fields, owned)
			}
		}
		return patches, nil
	})
	if err != nil {
		return err // 保留快照，允许显式重试或下次启动恢复
	}
	return os.Remove(s.path)
}
