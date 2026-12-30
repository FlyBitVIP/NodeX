package coreadapter

import (
	"io"
	"strings"

	"go.yaml.in/yaml/v3"
)

// 文档与订阅分开传输。普通订阅里的任意自定义键都不能声明自己是用户覆写。
type profileOverlay struct {
	text   string
	layers []map[string]any
}

const maxProfileOverlayLayers = 4

func mergeProfileFields(dst, patch map[string]any) {
	for key, value := range patch {
		if value == nil {
			delete(dst, key)
			continue
		}
		children, mapping := value.(map[string]any)
		if mapping {
			current, _ := dst[key].(map[string]any)
			if current == nil {
				current = make(map[string]any)
				dst[key] = current
			}
			mergeProfileFields(current, children)
		} else {
			// 数组整组替换，false、零和空列表都是有意提供的值。null 移除继承字段。
			dst[key] = value
		}
	}
}

// 端口、DNS 监听和 TUN 的运行对象由宿主创建。与 YAML 同步准备它们的副本，
// 确保预检、系统代理以及 Android VPN 看到的值与最终内核配置一致。
func settingsWithProfile(base CoreSettings, text string) (CoreSettings, error) {
	base.profile = nil
	if strings.TrimSpace(text) == "" {
		return base, nil
	}
	if len(text) > MaxConfigBytes {
		return base, failure("INVALID_CONFIG", "自定义覆写超过 10MiB", false)
	}
	decoder := yaml.NewDecoder(strings.NewReader(text))
	layers := make([]map[string]any, 0, maxProfileOverlayLayers)
	for {
		var fields map[string]any
		err := decoder.Decode(&fields)
		if err == io.EOF {
			break
		}
		if err != nil || fields == nil {
			return base, failure("INVALID_CONFIG", "每层覆写必须是 YAML 映射", false)
		}
		if len(layers) == maxProfileOverlayLayers {
			return base, failure("INVALID_CONFIG", "配置覆写层数超过上限", false)
		}
		// 每一层都检查平台保留字段，即使该字段之后会被更高优先级覆写。
		if err := applyProfileRuntimeSettings(&base, fields); err != nil {
			return base, err
		}
		layers = append(layers, fields)
	}
	if len(layers) == 0 {
		return base, nil
	}
	if err := validatePorts(base.Ports); err != nil {
		return base, err
	}
	base.profile = &profileOverlay{text: text, layers: layers}
	return base, nil
}

func applyProfileRuntimeSettings(base *CoreSettings, fields map[string]any) error {
	for _, key := range []string{"external-controller", "external-controller-tls", "external-controller-unix", "external-controller-pipe", "external-controller-routing-mark", "external-controller-cors", "external-ui", "external-ui-url", "external-ui-name", "external-doh-server", "secret", "script", "listeners", "tunnels", "iptables", "tls", "routing-mark", "interface-name", "profile", "global-client-fingerprint", "allow-lan", "bind-address", "mode"} {
		if _, present := fields[key]; present {
			return failure("INVALID_CONFIG", "字段 "+key+" 由 Nodex 的平台或连接设置管理", false)
		}
	}
	for key, port := range map[string]*int{"port": &base.Ports.HTTP, "mixed-port": &base.Ports.Mixed, "socks-port": &base.Ports.Socks, "redir-port": &base.Ports.Redir, "tproxy-port": &base.Ports.TProxy} {
		if value, exists := fields[key]; exists {
			n, ok := value.(int)
			if !ok {
				return failure("INVALID_PORT", key+" 需要整数", false)
			}
			*port = n
			if key == "mixed-port" {
				base.PortsConfigured = true
			}
		}
	}
	if value, exists := fields["log-level"]; exists {
		level, ok := value.(string)
		if !ok || !overrideEnum(level, "silent", "error", "warning", "info", "debug") {
			return failure("INVALID_CONFIG", "log-level 的值无效", false)
		}
		base.LogLevel = level
	}
	if value, exists := fields["dns"]; exists {
		dns, ok := value.(map[string]any)
		if !ok {
			return failure("INVALID_CONFIG", "dns 必须为 YAML 映射", false)
		}
		if listen, exists := dns["listen"]; exists {
			if err := validateDNSListen(listen); err != nil {
				return err
			}
			copied := map[string]any{}
			for k, v := range base.DNS {
				copied[k] = v
			}
			copied["listen"] = listen
			base.DNS = copied
		}
	}
	if value, exists := fields["tun"]; exists {
		tun, ok := value.(map[string]any)
		if !ok {
			return failure("INVALID_CONFIG", "tun 必须为 YAML 映射", false)
		}
		prefs := map[string]any{}
		for k, v := range base.Tun {
			prefs[k] = v
		}
		aliases := map[string]string{"stack": "stack", "mtu": "mtu", "auto-route": "autoRoute", "auto-detect-interface": "autoDetectInterface", "strict-route": "strictRoute", "dns-hijack": "dnsHijack"}
		for k, v := range tun {
			key, ok := aliases[k]
			if !ok {
				return failure("INVALID_CONFIG", "tun."+k+" 由平台管理", false)
			}
			prefs[key] = v
		}
		effective, err := cleanTunSettings(prefs)
		if err != nil {
			return err
		}
		base.Tun = effective
	}
	return nil
}

func (s CoreSettings) profileText() string {
	if s.profile == nil {
		return ""
	}
	return s.profile.text
}

func (overlay *profileOverlay) apply(raw map[string]any) error {
	if overlay == nil {
		return nil
	}
	// 端口、TUN 和日志级别由生效设置生成。显式指定的运行端口优先于文件值。
	touched := make(map[string]bool)
	for _, fields := range overlay.layers {
		for key, value := range fields {
			switch key {
			case "port", "mixed-port", "socks-port", "redir-port", "tproxy-port", "tun", "log-level":
				continue
			}
			// 必须在完整订阅上逐层应用。提前把各层合成一张补丁会丢失 null 的删除结果。
			mergeProfileFields(raw, map[string]any{key: value})
			touched[key] = true
		}
	}
	// 保留既有的 NTP/资源地址约束，并对新加入的 provider 重算本地缓存路径。
	for key := range touched {
		if allowedCoreOverride(key) {
			if _, err := cleanCoreOverrides(map[string]any{key: raw[key]}); err != nil {
				return err
			}
		}
	}
	if touched["proxy-providers"] {
		if err := normalizeProviderPaths(raw, "proxy-providers"); err != nil {
			return err
		}
	}
	if touched["rule-providers"] {
		if err := normalizeProviderPaths(raw, "rule-providers"); err != nil {
			return err
		}
	}
	return nil
}

func (s CoreSettings) hasProfilePort() bool {
	if s.profile == nil {
		return false
	}
	for _, fields := range s.profile.layers {
		if _, ok := fields["mixed-port"]; ok {
			return true
		}
	}
	return false
}
