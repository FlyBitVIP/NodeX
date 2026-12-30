package coreadapter

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/geodata"
	"github.com/metacubex/mihomo/component/geodata/router"
	"github.com/metacubex/mihomo/component/mmdb"
	C "github.com/metacubex/mihomo/constant"
	"github.com/oschwald/maxminddb-golang"
	"google.golang.org/protobuf/proto"
)

// 构造一个无地址记录的合法 MMDB，避免测试下载真实网络数据库或依赖用户文件。
func minimalGeoDatabase(label string) []byte {
	data := append(make([]byte, 16), []byte("\xab\xcd\xefMaxMind.com")...)
	data = append(data, byte(0xe6))
	stringValue := func(value string) { data = append(data, byte(0x40|len(value))); data = append(data, value...) }
	for _, field := range []struct {
		name  string
		value byte
	}{{"node_count", 0}, {"record_size", 24}, {"ip_version", 4}, {"binary_format_major_version", 2}, {"binary_format_minor_version", 0}} {
		stringValue(field.name)
		data = append(data, 0xa1, field.value)
	}
	stringValue("database_type")
	stringValue(label)
	return data
}

func TestGeoResourcesColdStartDefaultsAndFirstDatabaseUpdateAreSafe(t *testing.T) {
	e := previewEngine(t)
	for _, resource := range geoResources() {
		address := e.geoResourceURLLocked(resource.name)
		if !strings.HasPrefix(address, "https://") || validateTestURL(address) != nil {
			t.Fatalf("冷启动 %s 地址为空或无效", resource.name)
		}
	}
	data := minimalGeoDatabase("nodex-test")
	if reader, err := maxminddb.FromBytes(data); err != nil {
		t.Fatal(err)
	} else {
		reader.Close()
	}
	var userAgent string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { userAgent = r.UserAgent(); w.Write(data) }))
	defer server.Close()
	e.settings.Overrides = map[string]any{"geox-url": map[string]any{"asn": server.URL, "mmdb": server.URL}}
	for _, id := range []string{"geo:ASN", "geo:MMDB", "geo:ASN", "geo:MMDB"} {
		reply := featureCall(t, e, "resources.update", map[string]string{"id": id})
		if !reply.OK || e.state != "stopped" || e.generation != 0 || e.resourceUpdates != 0 || userAgent != e.settings.SubscriptionUserAgent {
			t.Fatalf("首次无旧文件的 Geo 更新失败或改变核心状态：%+v", reply)
		}
		resource := reply.Data.(map[string]any)
		if resource["requiresRestart"] != nil || resource["reloadedGeneration"] != nil {
			t.Fatal("冷启动更新要求重启或虚报内核运行")
		}
	}
	if actual, err := os.ReadFile(C.Path.ASN()); err != nil || !bytes.Equal(actual, data) {
		t.Fatal("ASN 新文件没有真实落地")
	}
}

func TestGeoDATUpdatesReplaceActiveMatchers(t *testing.T) {
	// 保持同一个内核和已经建立的 SOCKS 流，分别用更新前后不同的域名和网段验证实际匹配。
	upstream, _ := startSocksUpstream(t)
	data := func(name string, newer bool) []byte {
		label, subnet := "old.example", byte(100)
		if newer {
			label, subnet = "new.example", 101
		}
		var message proto.Message = &router.GeoSiteList{Entry: []*router.GeoSite{{CountryCode: "CN", Domain: []*router.Domain{{Value: label, Type: router.Domain_Full}}}}}
		if name == "GEOIP" {
			message = &router.GeoIPList{Entry: []*router.GeoIP{{CountryCode: "CN", Cidr: []*router.CIDR{{Ip: []byte{198, 51, subnet, 0}, Prefix: 24}}}}}
		}
		encoded, err := proto.Marshal(message)
		if err != nil {
			t.Fatal(err)
		}
		return encoded
	}
	newFiles := map[string][]byte{"/GEOIP": data("GEOIP", true), "/GEOSITE": data("GEOSITE", true)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(newFiles[r.URL.Path]) }))
	defer server.Close()
	config := fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']\ngeox-url: {geoip: '%s/GEOIP', geosite: '%s/GEOSITE'}\n", upstream.Port, server.URL, server.URL)
	e := featureEngine(t, config)
	geodata.ClearGeoIPCache()
	geodata.ClearGeoSiteCache()
	t.Cleanup(geodata.ClearGeoIPCache)
	t.Cleanup(geodata.ClearGeoSiteCache)
	for _, db := range geoResources() {
		if db.name == "GEOIP" || db.name == "GEOSITE" {
			if err := os.WriteFile(db.path(), data(db.name, false), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	// 正常使用 DAT 的配置会在装入规则前调用这两个内核路径解析器。
	C.Path.GeoIP()
	C.Path.GeoSite()
	check := func(newer bool) {
		t.Helper()
		ip, err := geodata.LoadGeoIPMatcher("cn")
		if err != nil {
			t.Fatal(err)
		}
		site, err := geodata.LoadGeoSiteMatcher("cn")
		if err != nil {
			t.Fatal(err)
		}
		if site.ApplyDomain("new.example") != newer || site.ApplyDomain("old.example") == newer ||
			ip.Match(netip.MustParseAddr("198.51.101.5")) != newer || ip.Match(netip.MustParseAddr("198.51.100.5")) == newer {
			t.Fatalf("实际 DAT 规则没有切换到期望版本 newer=%v", newer)
		}
	}
	check(false)
	conn := connectSocks(t, startEcho(t), e.port)
	defer conn.Close()
	for _, name := range []string{"GEOIP", "GEOSITE"} {
		if reply := featureCall(t, e, "resources.update", map[string]string{"id": "geo:" + name}); !reply.OK {
			t.Fatal(reply.Error)
		}
	}
	check(true)
	assertEcho(t, conn, "after-live-geo")
	if e.generation != 1 {
		t.Fatal("DAT 热更新意外重建了内核")
	}
}

func TestActiveASNReloadUsesSameConfigurationAndNewReader(t *testing.T) {
	// 预热上一次数据库映射，验证仅重启 Go 内核即可读到更新的文件。
	e := previewEngine(t)
	oldPath := C.Path.ASN()
	if err := os.WriteFile(oldPath, minimalGeoDatabase("old-asn"), 0600); err != nil {
		t.Fatal(err)
	}
	mmdb.ReloadASN()
	previous := mmdb.ASNInstance().Reader
	if previous.Metadata.DatabaseType != "old-asn" {
		t.Fatal("旧映射未加载")
	}
	// Windows 会锁定活动 mmap。将两份数据库置于独立目录并保持旧 reader 打开，
	// 模拟 Android 原子换名后新旧 reader 并存的状态。
	newDir := t.TempDir()
	C.SetHomeDir(newDir)
	if err := os.WriteFile(C.Path.ASN(), minimalGeoDatabase("new-asn"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { previous.Close(); mmdb.ReloadASN() })
	if err := geodata.InitASN(); err != nil {
		t.Fatal(err)
	}
	config := "proxies: [{name: A, type: socks5, server: 127.0.0.1, port: 8080}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['IP-ASN,42,DIRECT','MATCH,Pick']"
	if reply := featureCall(t, e, "core.start", map[string]any{"config": config, "revision": "geo-test"}); !reply.OK {
		t.Fatal(reply.Error)
	}
	t.Cleanup(func() { featureCall(t, e, "core.stop", nil) })
	e.invalidateGeoLocked("ASN")
	if err := e.activateMobileGeoLocked(); err != nil {
		t.Fatal(err)
	}
	current := mmdb.ASNInstance().Reader
	defer current.Close()
	if current == previous || current.Metadata.DatabaseType != "new-asn" || previous.Metadata.DatabaseType != "old-asn" ||
		e.generation != 2 || e.revision != "geo-test" || currentSelections()["Pick"] != "A" || len(e.pendingGeoReaders) != 0 {
		t.Fatal("未在原订阅内切换到新的 ASN 数据库")
	}
	if err := e.activateMobileGeoLocked(); err != nil || e.generation != 2 {
		t.Fatal("相同数据库重复触发重载")
	}
}

func TestGeoUpdateDoesNotOverwriteOldOnHTTPOrValidationFailure(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "ASN.mmdb")
	old := minimalGeoDatabase("old-data")
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	for _, status := range []int{http.StatusServiceUnavailable, http.StatusOK} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status); w.Write([]byte("not-a-database")) }))
		changed, err := updateGeoResource("ASN", server.URL, path, "GeoTest/1", false)
		server.Close()
		if err == nil || changed {
			t.Fatal("失败下载或无效数据库被当成成功")
		}
		actual, _ := os.ReadFile(path)
		if !bytes.Equal(actual, old) {
			t.Fatal("失败更新破坏了旧数据库")
		}
	}
	files, _ := os.ReadDir(directory)
	if len(files) != 1 {
		t.Fatal("更新失败遗留临时文件")
	}
}

func TestGeoUpdatesSerializeWithoutBlockingForwardingOrClosingCore(t *testing.T) {
	upstream, _ := startSocksUpstream(t)
	entered, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.Write(minimalGeoDatabase("new-test-data"))
	}))
	defer server.Close()
	configuration := fmt.Sprintf("proxies: [{name: A, type: socks5, server: 127.0.0.1, port: %d}]\nproxy-groups: [{name: Pick, type: select, proxies: [A]}]\nrules: ['MATCH,Pick']\ngeox-url: {asn: '%s'}\n", upstream.Port, server.URL)
	e := featureEngine(t, configuration)
	connection := connectSocks(t, startEcho(t), e.port)
	defer connection.Close()
	assertEcho(t, connection, "before-geo")
	finished := make(chan Reply, 1)
	go func() { finished <- featureCall(t, e, "resources.update", map[string]string{"id": "geo:ASN"}) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("Geo 下载未经过本机受控上游")
	}
	busy := featureCall(t, e, "resources.update", map[string]string{"id": "geo:MMDB"})
	if busy.OK || busy.Error.Code != "RESOURCE_BUSY" {
		t.Fatal("不同 Geo 资源仍可并发重入")
	}
	assertEcho(t, connection, "during-geo")
	close(release)
	if reply := <-finished; !reply.OK {
		t.Fatal(reply.Error)
	}
	assertEcho(t, connection, "after-geo")
	if e.state != "running" || e.generation != 1 || currentSelections()["Pick"] != "A" || e.resourceUpdates != 0 {
		t.Fatal("更新改变了转发实例、选择或没有释放名额")
	}
}
