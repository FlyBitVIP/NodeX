package coreadapter

import (
	"net"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/metacubex/mihomo/adapter/inbound"
	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	"github.com/metacubex/mihomo/hub/executor"
	"github.com/metacubex/mihomo/ntp/ntp"
	"github.com/metacubex/mihomo/tunnel"
)

func hotProfileReloadUnavailable() *APIError {
	return failure("HOT_RELOAD_UNAVAILABLE", "当前运行配置无法原地切换，需要重新建立连接", false)
}

func (e *Engine) canReloadProfileLocked(settings CoreSettings, port int, mode string, tun *bool) bool {
	ports := settings.Ports
	ports.Mixed = port
	if e.current == nil || configPorts(e.current) != ports || e.mode != mode || len(e.pendingGeoReaders) != 0 {
		return false
	}
	// 系统 VPN、应用的入站与 DNS 监听均不归 Mihomo 执行器管理。
	// 只有无需重绑它们的订阅切换才能在原连接中应用。
	activeTun := tunActive()
	if tun != nil && *tun != activeTun || activeTun && !reflect.DeepEqual(tunSettingsYAML(settings.Tun), tunSettingsYAML(e.appliedSettings.Tun)) {
		return false
	}
	address := effectiveDNSListen(settings)
	if dnsListenDisabled(address) {
		return e.dnsListener == nil
	}
	return e.dnsListener != nil && e.dnsListener.address == address
}

func prepareProfileRuntimeConfig(data []byte, disabled []int, localRuleCount int) (*config.Config, error) {
	// 与 Mihomo 的 /configs 热加载入口一样先解析候选配置。
	// 新目录的规则和节点全部校验通过前，不发布新版本或写入订阅状态。
	cfg, err := parseCoreConfig(data)
	if err != nil {
		return nil, failure("INVALID_CONFIG", "Mihomo 拒绝配置："+err.Error(), false)
	}
	if err := applyDisabledRoutingIndices(cfg.Rules, disabled); err != nil {
		closeConfigProviders(cfg)
		return nil, err
	}
	if err := installEntryRetries(cfg, data); err != nil {
		closeConfigProviders(cfg)
		return nil, failure("INVALID_CONFIG", "无法初始化节点入口拨号："+err.Error(), false)
	}
	protectLocalDomainRules(cfg.Rules, cfg.Proxies, localRuleCount)
	return cfg, nil
}

func (e *Engine) reloadProfileLocked(options StartOptions, data []byte, hash string, settings CoreSettings) (any, error) {
	cfg, err := prepareProfileRuntimeConfig(data, options.DisabledRuleIndices, options.LocalRuleCount)
	if err != nil {
		return nil, err
	}
	previous := e.current
	// 网卡地址和私网 Fake-IP 路由不能原地替换。即便系统始终接管双栈，关闭
	// IPv6 时也要清掉已建立的直连和 UDP 地址映射，避免它们跳过新配置的拨号检查。
	// 单改 dns.ipv6 不影响网卡及现有连接。
	if tunActive() && (previous.General.IPv6 != cfg.General.IPv6 ||
		tunCapturesIPv6(runtime.GOOS, previous.General) != tunCapturesIPv6(runtime.GOOS, cfg.General) ||
		!slices.Equal(previous.General.Tun.RouteExcludeAddress, cfg.General.Tun.RouteExcludeAddress)) {
		closeConfigProviders(cfg)
		if options.HotReloadOnly {
			return nil, hotProfileReloadUnavailable()
		}
		options.Mode = e.mode
		return e.reconnectLocked(options, e.allowLAN)
	}
	var retireUDP func()
	if err := e.applyRuntimeCoreLocked(cfg, true, func() error {
		if err := e.replaceOwnedDNSServiceLocked(); err != nil {
			return err
		}
		inbound.NodexSetLANAccess(cfg.General.LanAllowedIPs, cfg.General.LanDisAllowedIPs)
		resetAndRestoreSelections(cfg.Proxies, options.Selections, true, e.mode == "global", options.SyntheticGlobal)
		// 候选配置已经验证完成，在执行器恢复收包前隔离旧 NAT 项。
		retireUDP = tunnel.NodexBeginResetUDP(e.recentRequests.observe)
		return nil
	}); err != nil {
		// 候选 provider 失败时，旧对象保留切换前的选择、监听和配置版本。
		// 回滚直接复用旧对象，无需重新下载 provider 即可继续转发。
		restoreErr := e.applyRuntimeCoreLocked(previous, false, e.replaceOwnedDNSServiceLocked)
		closeConfigProviders(cfg)
		if restoreErr != nil {
			e.state = "error"
			e.lastError = "订阅切换失败，原配置恢复失败"
			return nil, failure("RESTORE_FAILED", e.lastError, true)
		}
		return nil, failure("RELOAD_FAILED", "订阅切换失败，已恢复原配置："+err.Error(), true)
	}
	if cfg.General.GeoAutoUpdate != previous.General.GeoAutoUpdate || cfg.General.GeoUpdateInterval != previous.General.GeoUpdateInterval {
		e.stopGeoSchedulerLocked()
		if cfg.General.GeoAutoUpdate {
			e.startGeoSchedulerLocked(cfg.General.GeoUpdateInterval)
		}
	}
	e.current = cfg
	publishProxyIndex(cfg.Proxies, cfg.Providers)
	e.activeConfig, e.configHash = data, hash
	e.sourceConfig, e.appliedSettings = options.Config, settings
	e.localRuleCount = options.LocalRuleCount
	e.revision = options.Revision
	if e.revision == "" {
		e.revision = hash
	}
	e.logMinimum.Store(int32(settingsLogLevel(settings.LogLevel)))
	e.updateSelection, e.egressCache = updateProxySelection{}, nil
	e.startTrafficLocked(options.ProfileID)
	closeConfigProviders(previous)
	e.finishRetirementLocked(nil, retireUDP)
	e.appendLog("info", "已热切换订阅，配置版本 "+e.revision)
	return e.snapshotLocked(), nil
}

func (e *Engine) replaceOwnedDNSServiceLocked() error {
	if e.dnsListener == nil {
		return nil
	}
	service := resolver.NodexDNS().DefaultService
	if service == nil {
		return failure("DNS_LISTEN_FAILED", "Mihomo DNS 服务未就绪", true)
	}
	e.dnsListener.service.Store(&dnsListenerService{Service: service})
	return nil
}

func (e *Engine) applyRuntimeCoreLocked(cfg *config.Config, initializeProviders bool, commit func() error) error {
	e.installSystemDNSLocked(cfg.DNS.Listen)
	// Mihomo 初始化 DNS 后，在首个 provider 拨号前安装观测器并启动已启用的 NTP 服务。
	// 入站监听由宿主绑定并检查错误，避免执行器重复占用同一端口。
	appliedNTP, dnsListen := cfg.NTP, cfg.DNS.Listen
	cfg.NTP, cfg.DNS.Listen = &config.NTP{}, ""
	defer func() { cfg.NTP, cfg.DNS.Listen = appliedNTP, dnsListen }()
	prepare := sync.OnceFunc(func() {
		e.resetEntryReferences(cfg)
		observeCoreResolvers(e, cfg)
		if appliedNTP.Enable {
			ntp.ReCreateNTPService(net.JoinHostPort(appliedNTP.Server, strconv.Itoa(appliedNTP.Port)),
				time.Duration(appliedNTP.Interval), appliedNTP.DialerProxy, tunnel.Tunnel, appliedNTP.WriteToSystem)
		}
	})
	if initializeProviders {
		guardProviderInitialization(cfg, prepare)
	}
	return executor.NodexApplyConfig(cfg, func() error {
		prepare()
		if err := waitForProviders(cfg); err != nil {
			return err
		}
		return commit()
	})
}

// 地理资源更新由宿主调度器取消，NTP 定时服务随内核关闭。
func stopRuntimeBackground() {
	ntp.ReCreateNTPService("", 0, "", nil, false)
}
