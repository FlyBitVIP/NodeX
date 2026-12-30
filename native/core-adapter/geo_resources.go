package coreadapter

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	mhttp "github.com/metacubex/http"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/geodata"
	_ "github.com/metacubex/mihomo/component/geodata/standard"
	mihomoHTTP "github.com/metacubex/mihomo/component/http"
	"github.com/metacubex/mihomo/component/mmdb"
	"github.com/metacubex/mihomo/config"
	"github.com/oschwald/maxminddb-golang"
)

// DAT 匹配器按键读取，官方的缓存失效接口可立即切换后续规则匹配。
// MMDB 与 ASN 的 reader 由进程持有，只在内核停止接受流量时重置。
// 不主动 Close 上一代映射，已经拿到 reader 的查询仍可正常结束。
func (e *Engine) invalidateGeoLocked(name string) {
	switch name {
	case "GEOIP":
		geodata.ClearGeoIPCache()
	case "GEOSITE":
		geodata.ClearGeoSiteCache()
	case "MMDB", "ASN":
		e.pendingGeoReaders[name] = true
		if e.state == "stopped" {
			e.resetPendingGeoReadersLocked()
		}
	}
}

func (e *Engine) resetPendingGeoReadersLocked() {
	if e.pendingGeoReaders["MMDB"] {
		mmdb.ReloadIP()
	}
	if e.pendingGeoReaders["ASN"] {
		mmdb.ReloadASN()
	}
	clear(e.pendingGeoReaders)
}

func (e *Engine) activateMobileGeoLocked() error {
	if e.state != "running" || e.resourceUpdates != 0 {
		return nil
	}
	needsIP := e.pendingGeoReaders["MMDB"] && !geodata.GeodataMode() && geodata.GeoIpEnable()
	needsASN := e.pendingGeoReaders["ASN"] && geodata.ASNEnable()
	if !needsIP && !needsASN {
		return nil
	}
	_, err := e.restartCurrentLocked(e.allowLAN)
	return err
}

// DefaultRawConfig 只构造数据，不执行 ParseRawConfig 的全局初始化。冷启动尚未连接时
// 也有固定内核对应的完整 URL，避免 ASN 等未初始化全局变量成为空地址。
func (e *Engine) geoResourceURLLocked(name string) string {
	defaults := config.DefaultRawConfig().GeoXUrl
	urls := map[string]string{"MMDB": defaults.Mmdb, "ASN": defaults.ASN, "GEOIP": defaults.GeoIp, "GEOSITE": defaults.GeoSite}
	if e.current != nil {
		current := e.current.General.GeoXUrl
		for key, value := range map[string]string{"MMDB": current.Mmdb, "ASN": current.ASN, "GEOIP": current.GeoIp, "GEOSITE": current.GeoSite} {
			if value != "" {
				urls[key] = value
			}
		}
	} else if override, ok := e.settings.Overrides["geox-url"].(map[string]any); ok {
		for key, field := range map[string]string{"MMDB": "mmdb", "ASN": "asn", "GEOIP": "geoip", "GEOSITE": "geosite"} {
			if value, ok := override[field].(string); ok && value != "" {
				urls[key] = value
			}
		}
	}
	return urls[name]
}

// 不调用 updater.UpdateMMDB/UpdateASN：这些函数会先打开并关闭旧 singleton，
// 首次文件不存在会触发上游 Fatal/os.Exit，运行中则可能关闭正在被规则查询的 mmap。
func updateGeoResource(name, address, destination, userAgent string, useRuntime bool) (bool, error) {
	if err := validateTestURL(address); err != nil {
		return false, fmt.Errorf("地理资源下载地址必须为有效 HTTP/HTTPS 地址")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var body io.ReadCloser
	var status int
	var err error
	if useRuntime {
		// 运行中沿用实际 Mihomo 路由；请求完成即关闭短期连接，不积累空闲 Transport。
		var response *mhttp.Response
		response, err = mihomoHTTP.HttpRequest(ctx, address, mhttp.MethodGet, map[string][]string{"Connection": {"close"}, "User-Agent": {userAgent}}, nil)
		if err == nil {
			body, status = response.Body, response.StatusCode
		}
	} else {
		// 冷启动未建立 inner tunnel，不能先调用它再依赖 panic/recover 作普通下载路径。
		transport := &http.Transport{Proxy: nil, DisableKeepAlives: true, DialContext: (&net.Dialer{Control: dialer.DefaultSocketHook}).DialContext}
		defer transport.CloseIdleConnections()
		request, requestErr := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if requestErr != nil {
			return false, requestErr
		}
		request.Header.Set("User-Agent", userAgent)
		var response *http.Response
		response, err = (&http.Client{Transport: transport}).Do(request)
		if err == nil {
			body, status = response.Body, response.StatusCode
		}
	}
	if err != nil {
		return false, fmt.Errorf("地理资源下载失败：%w", err)
	}
	defer body.Close()
	if status != http.StatusOK {
		return false, fmt.Errorf("地理资源下载返回 HTTP %d", status)
	}
	const maxGeoBytes = 128 << 20
	data, err := io.ReadAll(io.LimitReader(body, maxGeoBytes+1))
	if err != nil {
		return false, fmt.Errorf("读取地理资源失败：%w", err)
	}
	if len(data) == 0 || len(data) > maxGeoBytes {
		return false, fmt.Errorf("地理资源为空或超过 128MiB 上限")
	}
	if err := validateGeoResource(name, data); err != nil {
		return false, err
	}
	if previous, err := os.ReadFile(destination); err == nil && bytes.Equal(previous, data) {
		return false, nil
	}
	if err := atomicWriteGeoResource(destination, data); err != nil {
		return false, err
	}
	return true, nil
}

func validateGeoResource(name string, data []byte) error {
	switch name {
	case "MMDB", "ASN":
		reader, err := maxminddb.FromBytes(data)
		if err != nil {
			return fmt.Errorf("%s 数据库格式无效：%w", name, err)
		}
		return reader.Close()
	case "GEOIP", "GEOSITE":
		loader, err := geodata.GetGeoDataLoader("standard")
		if err != nil {
			return err
		}
		if name == "GEOIP" {
			_, err = loader.LoadIPByBytes(data, "cn")
		} else {
			_, err = loader.LoadSiteByBytes(data, "cn")
		}
		if err != nil {
			return fmt.Errorf("%s 数据库格式无效：%w", name, err)
		}
		return nil
	}
	return fmt.Errorf("未知地理资源类型")
}

func atomicWriteGeoResource(destination string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(destination), ".geo-update-*")
	if err != nil {
		return fmt.Errorf("创建地理资源临时文件失败：%w", err)
	}
	path := file.Name()
	defer os.Remove(path)
	if _, err := file.Write(data); err != nil {
		file.Close()
		return fmt.Errorf("写入地理资源失败：%w", err)
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return fmt.Errorf("同步地理资源失败：%w", err)
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(path, destination); err != nil {
		return fmt.Errorf("替换地理资源失败，旧文件保持不变（可能被运行中数据库占用，请退出程序后重试）：%w", err)
	}
	return nil
}
