// Package config 提供客户端和内核共用的内置默认值与取值范围。
package config

import (
	_ "embed"
	"encoding/json"
)

//go:embed shared.json
var data []byte

// Ports 定义本机代理监听端口，0 表示禁用对应入口。
type Ports struct {
	Mixed  int `json:"mixed"`  // HTTP 和 SOCKS 共用的混合代理端口。
	HTTP   int `json:"http"`   // 独立 HTTP 代理端口。
	Socks  int `json:"socks"`  // 独立 SOCKS 代理端口。
	Redir  int `json:"redir"`  // 接收系统重定向流量的透明代理端口。
	TProxy int `json:"tproxy"` // Linux TProxy 透明代理端口。
}

// Defaults 定义未指定对应配置时采用的初始值。
type Defaults struct {
	Mode                  string   `json:"mode"`                  // 内核初始分流模式。
	Ports                 Ports    `json:"ports"`                 // 用户尚未配置监听端口时的初始值。
	TestURL               string   `json:"testUrl"`               // 节点测速和诊断使用的 HTTP 或 HTTPS 目标。
	TestTimeoutMS         int      `json:"testTimeoutMs"`         // 单次节点测速或诊断的超时时间，单位为毫秒。
	SubscriptionTimeoutMS int64    `json:"subscriptionTimeoutMs"` // 单次订阅下载的总超时时间，单位为毫秒。
	DNSQueryType          string   `json:"dnsQueryType"`          // 手动 DNS 查询的记录类型。
	DNSQueryTimeoutMS     int      `json:"dnsQueryTimeoutMs"`     // 手动 DNS 查询的超时时间，单位为毫秒。
	WindowsDNSListen      string   `json:"windowsDnsListen"`      // Windows 本机 DNS 服务的监听地址和端口。
	DesktopTunMTU         uint32   `json:"desktopTunMtu"`         // 桌面端虚拟网卡的最大传输单元，单位为字节。
	DesktopTunDNSHijack   string   `json:"desktopTunDnsHijack"`   // 桌面端虚拟网卡接管 DNS 请求的目标地址和端口。
	LogLevel              string   `json:"logLevel"`              // 内核日志的最低输出级别。
	TCPConcurrent         bool     `json:"tcpConcurrent"`         // 是否并发连接域名的多个解析地址并采用最先成功的连接。
	UnifiedDelay          bool     `json:"unifiedDelay"`          // 是否使用统一延迟测量，减少代理握手耗时对结果的影响。
	Overrides             struct { // 清空对应覆写项后恢复的应用默认值。
		ETagSupport       bool   `json:"etag-support"`        // 下载资源时是否允许使用 ETag 条件请求。
		GeoDataLoader     string `json:"geodata-loader"`      // 地理数据库的加载方式。
		GeoAutoUpdate     bool   `json:"geo-auto-update"`     // 是否定期更新地理资源。
		GeoUpdateInterval int    `json:"geo-update-interval"` // 自动检查地理资源更新的间隔，单位为小时。
	} `json:"overrides"`
	TrafficRetentionDays int `json:"trafficRetentionDays"` // 流量统计历史保留的自然日数。
}

// Limits 定义设置校验和单次请求使用的取值边界。
type Limits struct {
	MinTestTimeoutMS         int   `json:"minTestTimeoutMs"`         // 可保存的测速超时下限，单位为毫秒。
	MaxTestTimeoutMS         int   `json:"maxTestTimeoutMs"`         // 测速设置和单次测速、诊断的超时上限，单位为毫秒。
	MaxTestURLLength         int   `json:"maxTestUrlLength"`         // 内核接受的测速地址最大字节数。
	MaxSubscriptionTimeoutMS int64 `json:"maxSubscriptionTimeoutMs"` // 订阅下载超时上限，单位为毫秒。
	MaxUserAgentLength       int   `json:"maxUserAgentLength"`       // 订阅和远程规则请求的 User-Agent 最大字节数。
	MaxTrafficRetentionDays  int   `json:"maxTrafficRetentionDays"`  // 流量记录保留和查询的最大天数。
	MinTunMTU                int   `json:"minTunMtu"`                // 虚拟网卡可配置的最小 MTU，单位为字节。
	MaxTunMTU                int   `json:"maxTunMtu"`                // 虚拟网卡可配置的最大 MTU，单位为字节。
	MaxDNSHijackEntries      int   `json:"maxDnsHijackEntries"`      // 虚拟网卡可接管的 DNS 目标地址条数上限。
	MaxDNSQueryTimeoutMS     int   `json:"maxDnsQueryTimeoutMs"`     // 手动 DNS 查询的超时上限，单位为毫秒。
}

// sharedConfig 对应共享配置文件中的运行参数。
type sharedConfig struct {
	Defaults              Defaults `json:"defaults"` // 内核与客户端共用的默认值。
	Limits                Limits   `json:"limits"`   // 客户端输入和内核执行的共同限制。
	SubscriptionUserAgent struct { // 未设自定义值时生成订阅请求的 User-Agent。
		Prefix    string            `json:"prefix"`    // 位于平台名称之前的产品标识。
		Suffix    string            `json:"suffix"`    // 附在发布版本之后的兼容性标识。
		Platforms map[string]string `json:"platforms"` // 客户端平台标识与请求头中平台名称的对应关系。
	} `json:"subscriptionUserAgent"`
}

var shared = func() (value sharedConfig) {
	if err := json.Unmarshal(data, &value); err != nil {
		panic("无效的 Nodex 内置配置：" + err.Error())
	}
	return value
}()

// Application 按值返回设置，调用方的修改不会影响其他引擎实例。
func Application() (Defaults, Limits) { return shared.Defaults, shared.Limits }

// SubscriptionUserAgent 按平台和发布版本生成订阅请求头，未知平台沿用传入的名称。
func SubscriptionUserAgent(platform, version string) string {
	ua := shared.SubscriptionUserAgent
	if name := ua.Platforms[platform]; name != "" {
		platform = name
	}
	return ua.Prefix + platform + "/" + version + ua.Suffix
}
