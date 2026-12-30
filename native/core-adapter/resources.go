package coreadapter

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

type Resource struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Kind               string `json:"kind"`
	VehicleType        string `json:"vehicleType"`
	Count              int    `json:"count"`
	Size               int64  `json:"size"`
	UpdatedAt          string `json:"updatedAt,omitempty"`
	Updating           bool   `json:"updating"`
	CanUpdate          bool   `json:"canUpdate"`
	ReloadedGeneration uint64 `json:"reloadedGeneration,omitempty"`
}

type geoResource struct {
	name     string
	filename string
	aliases  []string
}

func geoResources() []geoResource {
	return []geoResource{
		{"MMDB", "geoip.metadb", []string{"Country.mmdb", "geoip.db"}},
		{"ASN", "ASN.mmdb", nil}, {"GEOIP", "GeoIP.dat", nil}, {"GEOSITE", "GeoSite.dat", nil},
	}
}

func (r geoResource) matchesFilename(name string) bool {
	if strings.EqualFold(name, r.filename) {
		return true
	}
	for _, alias := range r.aliases {
		if strings.EqualFold(name, alias) {
			return true
		}
	}
	return false
}

func (r geoResource) path() string {
	// 官方 MMDB() 与 GeoIP() 都会修改同一个全局 GeoipName。列表和后台下载
	// 只需定位磁盘文件，不能因读取一行文件信息就让正在工作的 DAT 规则改读 MMDB。
	dir := C.Path.HomeDir()
	files, _ := os.ReadDir(dir)
	for _, file := range files {
		if file.IsDir() {
			continue
		}
		if r.matchesFilename(file.Name()) {
			return filepath.Join(dir, file.Name())
		}
	}
	return filepath.Join(dir, r.filename)
}

func unwrapProvider(p P.Provider) P.Provider {
	switch p := p.(type) {
	case *readyProxyProvider:
		return p.ProxyProvider
	case *readyRuleProvider:
		return p.RuleProvider
	default:
		return p
	}
}

func resourceFileInfo(resource *Resource, path string) {
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
		resource.Size = info.Size()
		resource.UpdatedAt = info.ModTime().UTC().Format(time.RFC3339Nano)
	}
}

func (e *Engine) providerResource(p P.Provider, kind string) Resource {
	resource := Resource{ID: kind + ":" + p.Name(), Name: p.Name(), Kind: kind, VehicleType: p.VehicleType().String(), CanUpdate: p.VehicleType() == P.HTTP}
	if counter, ok := p.(interface{ Count() int }); ok {
		resource.Count = counter.Count()
	}
	if holder, ok := unwrapProvider(p).(interface{ Vehicle() P.Vehicle }); ok {
		resourceFileInfo(&resource, holder.Vehicle().Path())
	}
	resource.Updating = e.resourceUpdating[resource.ID]
	return resource
}

func (e *Engine) resourcesLocked() []Resource {
	result := []Resource{}
	if e.current != nil {
		for _, p := range e.current.Providers {
			if p.VehicleType() != P.Compatible {
				result = append(result, e.providerResource(p, "proxy"))
			}
		}
		for _, p := range e.current.RuleProviders {
			if p.VehicleType() != P.Compatible {
				result = append(result, e.providerResource(p, "rule"))
			}
		}
	}
	for _, geo := range geoResources() {
		resource := Resource{ID: "geo:" + geo.name, Name: geo.name, Kind: "geo", VehicleType: "HTTP", CanUpdate: true, Updating: e.resourceUpdating["geo:"+geo.name]}
		resourceFileInfo(&resource, geo.path())
		result = append(result, resource)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}

func (e *Engine) updateResource(payload string) (any, error) {
	return e.updateResourceWithActivation(payload, true)
}

func (e *Engine) updateResourceWithActivation(payload string, activate bool) (any, error) {
	var options struct {
		ID               string  `json:"id"`
		ProfileID        *string `json:"profileId"`
		ExpectedRevision *string `json:"expectedRevision"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	if scoped := options.ProfileID != nil || options.ExpectedRevision != nil; scoped {
		name, rule := strings.CutPrefix(options.ID, "rule:")
		if !rule || name == "" || options.ProfileID == nil || !validTrafficProfile(*options.ProfileID) ||
			options.ExpectedRevision == nil || *options.ExpectedRevision == "" {
			return nil, failure("INVALID_REQUEST", "定向更新需要远程规则集、订阅和配置版本", false)
		}
	}
	// 资源名称可以在不同订阅中重复，必须锁定界面所见的订阅和配置版本。
	matchesTarget := func() bool {
		return options.ProfileID == nil || (e.state == "running" && e.current != nil &&
			e.traffic.profile == *options.ProfileID && e.revision == *options.ExpectedRevision)
	}
	isGeo := strings.HasPrefix(options.ID, "geo:")
	e.mu.Lock()
	if e.state == "stopping" {
		e.mu.Unlock()
		return nil, failure("RESOURCE_BUSY", "隧道正在关闭，未开始新的资源更新", true)
	}
	if e.dataDir == "" {
		e.mu.Unlock()
		return nil, failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	if !matchesTarget() {
		e.mu.Unlock()
		return nil, failure("STALE_OPERATION", "远程规则所属订阅或配置已切换，请刷新后重试", true)
	}
	if e.resourceUpdating[options.ID] {
		e.mu.Unlock()
		return nil, failure("RESOURCE_BUSY", "该资源正在更新，请稍后重试", true)
	}
	var update func() error
	var geoChanged bool
	if isGeo {
		// Geo 缓存/文件是进程级共享资源，不同类型也不能交错写入或触发旧 mmap 重载。
		for id := range e.resourceUpdating {
			if strings.HasPrefix(id, "geo:") {
				e.mu.Unlock()
				return nil, failure("RESOURCE_BUSY", "地理资源正在更新，请完成后再更新其他地理资源", true)
			}
		}
		for _, geo := range geoResources() {
			if options.ID == "geo:"+geo.name {
				address := e.geoResourceURLLocked(geo.name)
				path := geo.path()
				useRuntime := e.state == "running" && e.current != nil
				userAgent := e.settings.SubscriptionUserAgent
				update = func() error {
					var err error
					geoChanged, err = updateGeoResource(geo.name, address, path, userAgent, useRuntime)
					return err
				}
				break
			}
		}
	} else if e.state == "running" && e.current != nil {
		for _, p := range e.current.Providers {
			if options.ID == "proxy:"+p.Name() && p.VehicleType() == P.HTTP {
				update = p.Update
				break
			}
		}
		for _, p := range e.current.RuleProviders {
			if options.ID == "rule:"+p.Name() && p.VehicleType() == P.HTTP {
				update = p.Update
				break
			}
		}
	}
	if update == nil {
		e.mu.Unlock()
		return nil, failure("RESOURCE_NOT_UPDATABLE", "找不到可更新的 HTTP 资源，内置或 inline 资源无需下载", false)
	}
	e.resourceUpdates++
	e.resourceUpdating[options.ID] = true
	e.mu.Unlock()
	// 使用内核的受控下载/解析/原子更新路径；网络等待不占有 Engine 锁，
	// 界面仍可读取状态，且转发、测速、选择节点均继续工作。
	err := runResourceUpdate(update)
	e.mu.Lock()
	defer e.mu.Unlock()
	e.resourceUpdates--
	delete(e.resourceUpdating, options.ID)
	if e.state == "stopping" {
		// 系统隧道已释放，下载结束时无论成功与否都需释放最后一个使用权。
		// 在释放互斥锁前完成停机，避免新会话启动后又被旧任务关闭。
		if geoChanged {
			e.invalidateGeoLocked(strings.TrimPrefix(options.ID, "geo:"))
		}
		if e.resourceUpdates == 0 {
			if stopErr := e.stopRuntimeLocked(false); stopErr != nil {
				return nil, stopErr
			}
		}
		return nil, failure("STALE_OPERATION", "资源更新期间隧道已关闭", false)
	}
	if !matchesTarget() {
		return nil, failure("STALE_OPERATION", "远程规则更新期间所属订阅或配置已切换，请刷新后重试", true)
	}
	if err != nil {
		message := fmt.Sprintf("资源 %s 更新失败：%s", options.ID, redactLog(err.Error()))
		e.appendLog("warning", message)
		return nil, failure("RESOURCE_UPDATE_FAILED", message, true)
	}
	before := e.generation
	if geoChanged {
		e.invalidateGeoLocked(strings.TrimPrefix(options.ID, "geo:"))
	}
	// 定向更新仅替换指定规则集，通用资源更新负责应用地理数据库。
	if options.ProfileID == nil && activate && (runtime.GOOS == "android" || runtime.GOOS == "ios") {
		if err := e.activateMobileGeoLocked(); err != nil {
			return nil, err
		}
	}
	for _, resource := range e.resourcesLocked() {
		if resource.ID == options.ID {
			if e.generation != before {
				resource.ReloadedGeneration = e.generation
			}
			return resource, nil
		}
	}
	return nil, failure("RESOURCE_NOT_FOUND", "更新后资源已不存在", true)
}

func runResourceUpdate(update func() error) (err error) {
	defer func() {
		if recover() != nil {
			err = fmt.Errorf("资源更新出现内部异常，旧配置保持运行")
		}
	}()
	return update()
}
