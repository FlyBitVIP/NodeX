package coreadapter

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"runtime"
	"strings"

	"go.yaml.in/yaml/v3"
)

// 候选阶段只操作 YAML 节点，不能调用会临时改写进程全局变量的 Mihomo Parse。
func normalizeConfig(input string, mode string, allowLAN bool) ([]byte, string, error) {
	return normalizeConfigForPort(input, mode, allowLAN, appDefaults.Ports.Mixed)
}

func normalizeConfigForPort(input string, mode string, allowLAN bool, port int) ([]byte, string, error) {
	if len(input) == 0 || len(input) > MaxConfigBytes {
		return nil, "", failure("INVALID_CONFIG", "配置为空或超过 10MiB 上限", false)
	}
	decoder := yaml.NewDecoder(strings.NewReader(input))
	var raw map[string]any
	if err := decoder.Decode(&raw); err != nil {
		return nil, "", failure("INVALID_CONFIG", "YAML 格式错误："+err.Error(), false)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return nil, "", failure("INVALID_CONFIG", "只允许一个 YAML 文档", false)
	}
	if raw == nil {
		return nil, "", failure("INVALID_CONFIG", "配置必须为 YAML 对象", false)
	}
	if mode != "" && mode != "rule" && mode != "global" && mode != "direct" {
		return nil, "", failure("INVALID_MODE", "模式仅支持 rule、global、direct", false)
	}
	// Mihomo 根据节点配置或协议默认值选择客户端指纹，忽略全局指纹。
	delete(raw, "global-client-fingerprint")
	for _, key := range []string{"external-controller", "external-controller-tls", "external-controller-unix", "external-controller-pipe", "external-controller-routing-mark", "external-controller-cors", "external-ui", "external-ui-url", "external-ui-name", "external-doh-server", "secret", "script", "listeners", "tunnels", "interface-name", "routing-mark", "iptables", "tls", "authentication", "sniffer"} {
		delete(raw, key)
	}
	for _, key := range []string{"port", "socks-port", "redir-port", "tproxy-port"} {
		raw[key] = 0
	}
	raw["mixed-port"] = port
	raw["allow-lan"] = allowLAN
	raw["bind-address"] = "127.0.0.1"
	if allowLAN {
		raw["bind-address"] = "*"
	}
	raw["tun"] = map[string]any{"enable": false}
	raw["ntp"] = map[string]any{"enable": false, "write-to-system": false}
	raw["profile"] = map[string]any{"store-selected": false, "store-fake-ip": false}
	raw["geo-auto-update"] = false
	raw["log-level"] = appDefaults.LogLevel
	if mode != "" {
		raw["mode"] = mode
	}
	if _, ok := raw["mode"]; !ok {
		raw["mode"] = appDefaults.Mode
	}
	dns, ok := raw["dns"].(map[string]any)
	if !ok {
		dns = map[string]any{}
		raw["dns"] = dns
	}
	dns["enable"] = true
	dns["listen"] = ""
	if _, ok := dns["nameserver"]; !ok {
		// 订阅未指定 DNS 时默认使用系统解析器，
		// 避免预设的 DoH 不可达时所有域名节点同时解析失败。
		dns["nameserver"] = []string{"system"}
		// Apple 平台默认使用 DoH，显式选择 system 时使用物理网络的 DNS。
		if runtime.GOOS == "darwin" || runtime.GOOS == "ios" {
			dns["nameserver"] = []string{"https://1.1.1.1/dns-query", "https://dns.google/dns-query"}
		}
	}
	// provider 的写入范围限于其相对缓存目录，防止订阅覆盖快照或读取任意文件。
	for _, section := range []string{"proxy-providers", "rule-providers"} {
		if err := normalizeProviderPaths(raw, section); err != nil {
			return nil, "", err
		}
	}
	buf, err := yaml.Marshal(raw)
	if err != nil {
		return nil, "", err
	}
	hash := sha256.Sum256(buf)
	return buf, hex.EncodeToString(hash[:]), nil
}

type ValidationResult struct {
	ProfileOverrideSupported  bool     `json:"profileOverrideSupported,omitempty"`
	ValidationSettingsApplied bool     `json:"validationSettingsApplied,omitempty"`
	Config                    string   `json:"config,omitempty"`
	Valid                     bool     `json:"valid"`
	Hash                      string   `json:"hash"`
	Level                     string   `json:"level"`
	Warnings                  []string `json:"warnings"`
}

func decodePayload(payload string, target any) error {
	if payload == "" {
		payload = "{}"
	}
	if len(payload) > MaxConfigBytes+4096 {
		return failure("REQUEST_TOO_LARGE", "请求超过上限", false)
	}
	decoder := json.NewDecoder(strings.NewReader(payload))
	if err := decoder.Decode(target); err != nil {
		return failure("INVALID_REQUEST", "JSON 参数错误："+err.Error(), false)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return failure("INVALID_REQUEST", "JSON 参数包含多余内容", false)
	}
	return nil
}

func validateNormalized(data []byte) error {
	_, err := parseCoreConfig(data)
	if err != nil {
		return failure("INVALID_CONFIG", fmt.Sprintf("Mihomo 配置校验失败：%v", err), false)
	}
	return nil
}

func cloneBytes(b []byte) []byte { return bytes.Clone(b) }

func normalizeProviderPaths(raw map[string]any, section string) error {
	value, exists := raw[section]
	if !exists || value == nil {
		return nil
	}
	providers, ok := value.(map[string]any)
	if !ok {
		return failure("INVALID_CONFIG", section+" 必须为 YAML 映射", false)
	}
	for name, item := range providers {
		provider, ok := item.(map[string]any)
		if !ok {
			return failure("INVALID_CONFIG", "provider 必须为对象", false)
		}
		if provider["type"] == "file" {
			return failure("UNSUPPORTED_PROVIDER", "首版不允许订阅读取本地 file provider", false)
		}
		delete(provider, "path")
		if scope, exists := provider[managedRuleScopeKey]; exists {
			if value, valid := scope.(string); !valid || !validRemoteRuleScope(value) {
				return failure("INVALID_CONFIG", "规则集缓存的订阅标识无效", false)
			}
		}
		managed := section == "rule-providers" && provider[managedRuleProviderKey] == true
		if managed {
			// 下载实现变更不应让同一规则的旧缓存失效。
			delete(provider, managedRuleProviderKey)
		}
		identity, _ := yaml.Marshal(provider)
		if managed {
			provider[managedRuleProviderKey] = true
		}
		sum := sha256.Sum256(append([]byte(section+"/"+name+"/"), identity...))
		provider["path"] = filepath.ToSlash(filepath.Join("providers", hex.EncodeToString(sum[:12])+".cache"))
	}
	return nil
}
