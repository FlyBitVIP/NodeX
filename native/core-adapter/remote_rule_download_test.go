package coreadapter

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resource"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/rules"
	ruleprovider "github.com/metacubex/mihomo/rules/provider"
	"github.com/metacubex/mihomo/tunnel"
)

func TestRemoteRuleContentFormats(t *testing.T) {
	cases := []struct {
		name, body, expectedBehavior, expectedFormat, expectedLine string
	}{
		{"Clash Premium payload", "payload:\n  - '+.example.test'\n", "domain", "yaml", "+.example.test"},
		{"YAML flow sequence", "payload: [example.test, '+.example.org']", "domain", "yaml", "+.example.org"},
		{"Stash YAML rules", "rules:\n  - DOMAIN-SUFFIX,example.test\n", "classical", "yaml", "DOMAIN-SUFFIX,example.test"},
		{"IPv4 and IPv6", "# list\n198.51.100.1\n2001:db8::/32\n", "ipcidr", "text", "198.51.100.1/32"},
		{"Mixed", "[Rule]\n+.example.test\nIP-CIDR,198.51.100.0/24,no-resolve\n", "classical", "text", "DOMAIN-SUFFIX,example.test"},
		{"BOM and PROCESS-NAME", "\ufeff// comment\nPROCESS-NAME,test.exe\n", "classical", "text", "PROCESS-NAME,test.exe"},
	}
	for _, example := range cases {
		t.Run(example.name, func(t *testing.T) {
			result, err := normalizeRemoteRuleContent([]byte(example.body), "", "")
			if err != nil || result.behavior != example.expectedBehavior || result.format != example.expectedFormat ||
				!bytes.Contains(result.data, []byte(example.expectedLine)) {
				t.Fatalf("识别结果错误：%+v, %v", result, err)
			}
		})
	}
	for _, behavior := range []P.RuleBehavior{P.Domain, P.IPCIDR} {
		source := "payload:\n  - '+.example.test'\n"
		if behavior == P.IPCIDR {
			source = "payload:\n  - 198.51.100.0/24\n  - 2001:db8::/32\n"
		}
		var buffer bytes.Buffer
		if err := ruleprovider.ConvertToMrs([]byte(source), behavior, P.YamlRule, &buffer); err != nil {
			t.Fatal(err)
		}
		result, err := normalizeRemoteRuleContent(buffer.Bytes(), "", "")
		if err != nil || result.behavior != strings.ToLower(behavior.String()) || result.format != "mrs" || !bytes.Equal(result.data, buffer.Bytes()) {
			t.Fatalf("Mihomo 生成的 %v MRS 无法识别：%+v, %v", behavior, result, err)
		}
		if _, err := normalizeRemoteRuleContent(buffer.Bytes()[:buffer.Len()-2], "", ""); err == nil {
			t.Fatal("接受了被截断的 MRS")
		}
	}
	if _, err := normalizeRemoteRuleContent([]byte("<html>authentication required</html>"), "", ""); err == nil {
		t.Fatal("接受了 HTML 页面")
	}
	if _, err := normalizeRemoteRuleContent([]byte("IP-CIDR,198.51.100.0/24\n"), "domain", "text"); err == nil {
		t.Fatal("接受了与手动设置不匹配的行为")
	}
}

func TestRemoteRulePrepareUsesTheSameCacheWithoutHoldingEngineLock(t *testing.T) {
	var requests atomic.Int32
	releaseResponse := make(chan struct{})
	requestStarted := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			close(requestStarted)
			<-releaseResponse
		}
		if r.Header.Get("Authorization") != "Bearer rules-fixture" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = fmt.Fprint(w, "payload:\n  - '+.accepted.example.test'\n")
	}))
	defer server.Close()
	e := featureEngine(t, "rules: ['MATCH,DIRECT']")
	replies := make(chan string, 1)
	go func() {
		replies <- e.Invoke("resources.prepareRule", fmt.Sprintf(
			`{"name":"domains","url":"%s/clash.txt","interval":0,"headers":{"Authorization":["Bearer rules-fixture"]}}`, server.URL))
	}()
	select {
	case <-requestStarted:
	case <-time.After(5 * time.Second):
		close(releaseResponse)
		t.Fatal("未请求规则地址")
	}
	snapshot := make(chan struct{})
	go func() {
		_ = e.Invoke("core.snapshot", "{}")
		close(snapshot)
	}()
	select {
	case <-snapshot:
		close(releaseResponse)
	case <-time.After(time.Second):
		close(releaseResponse)
		t.Fatal("下载占用了核心生命周期锁")
	}
	prepared := <-replies
	if !strings.Contains(prepared, `"behavior":"domain"`) || !strings.Contains(prepared, `"format":"yaml"`) {
		t.Fatalf("预取失败：%s", prepared)
	}
	configuration := fmt.Sprintf(`
rule-providers:
  domains:
    type: http
    url: '%s/clash.txt'
    behavior: domain
    format: yaml
    interval: 0
    size-limit: 16777216
    x-nodex-managed: true
    header:
      authorization: ['Bearer rules-fixture']
rules: ['RULE-SET,domains,REJECT', 'MATCH,DIRECT']
`, server.URL)
	reply := featureCall(t, e, "core.start", StartOptions{
		Config: configuration, ProfileID: "remote-rule-test", Revision: "remote-rules",
		SwitchProfile: true, ConfirmReconnect: true,
	})
	if !reply.OK {
		t.Fatalf("预取规则无法被核心使用：%+v", reply.Error)
	}
	p := e.current.RuleProviders["domains"]
	if requests.Load() != 1 || !p.Match(&C.Metadata{Host: "sub.accepted.example.test"}, C.RuleMatchHelper{}) {
		t.Fatalf("没有复用缓存或规则未应用，请求数 %d", requests.Load())
	}
	updated := featureCall(t, e, "resources.update", map[string]string{
		"id": "rule:domains", "profileId": "remote-rule-test", "expectedRevision": "remote-rules",
	})
	if !updated.OK || requests.Load() != 2 {
		t.Fatalf("管理规则没有沿用当前下载逻辑热更新：%+v，请求数 %d", updated.Error, requests.Load())
	}
}

func TestRemoteRuleBasicAuthAndRedirect(t *testing.T) {
	referred := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Token") != "" || r.Header.Get("Referer") != "" {
			t.Error("跨来源请求包含原规则源凭据")
		}
		_, _ = io.WriteString(w, "+.example.test\n")
	}))
	defer referred.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, ok := r.BasicAuth()
		if !ok || user != "reader" || password != "private-pass" || r.Header.Get("Token") != "private-header" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/fail" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		http.Redirect(w, r, referred.URL, http.StatusFound)
	}))
	defer source.Close()
	dial := (&net.Dialer{}).DialContext
	addressWithUser := strings.Replace(source.URL, "://", "://reader:private-pass@", 1)
	for _, path := range []string{"/", "/fail?private-query"} {
		target, err := remoteRuleURL(addressWithUser + path)
		if err != nil {
			t.Fatal(err)
		}
		data, err := fetchRemoteRule(context.Background(), target, http.Header{"Token": {"private-header"}}, "rules-test", dial, nil)
		if path == "/" && (err != nil || string(data) != "+.example.test\n") {
			t.Fatalf("规则下载或跳转失败：%q, %v", data, err)
		}
		if path != "/" && (err == nil || !strings.Contains(err.Error(), "HTTP 403") ||
			strings.Contains(err.Error(), "private-") || strings.Contains(err.Error(), source.URL)) {
			t.Fatalf("响应错误未去除凭据：%v", err)
		}
	}
	blob, err := remoteRuleURL("https://github.com/Loyalsoldier/clash-rules/blob/release/reject.txt")
	if err != nil || blob.String() != "https://github.com/Loyalsoldier/clash-rules/raw/release/reject.txt" {
		t.Fatalf("GitHub 网页链接未转换：%v, %v", blob, err)
	}
}

// 可用公开仓库的最新文件验证全部示例，根据环境变量选择本地已下载语料，不在默认单测中依赖公网。
func TestRemoteRuleLoyalsoldierCorpus(t *testing.T) {
	directory := os.Getenv("NODEX_LOYALSOLDIER_TEST_DIR")
	if directory == "" {
		t.Skip("没有设置 Loyalsoldier 最新语料目录")
	}
	// 此用例直接构造规则提供器，绕过了 Mihomo 的 parseRuleProviders。
	// 单独运行也要像正常启动一样注册更新回调，不能依赖其他用例先解析配置。
	ruleprovider.SetTunnel(tunnel.Tunnel)
	for behavior, names := range map[string][]string{
		"domain":    {"reject", "icloud", "apple", "google", "proxy", "direct", "private", "gfw", "tld-not-cn"},
		"ipcidr":    {"telegramcidr", "cncidr", "lancidr"},
		"classical": {"applications"},
	} {
		for _, name := range names {
			t.Run(name, func(t *testing.T) {
				data, err := os.ReadFile(filepath.Join(directory, name+".txt"))
				if err != nil {
					t.Fatal(err)
				}
				content, err := normalizeRemoteRuleContent(data, "", "")
				if err != nil || content.behavior != behavior || content.format != "yaml" {
					t.Fatalf("仓库规则不兼容：类型 %q, 格式 %q, %v", content.behavior, content.format, err)
				}
				path := filepath.Join(t.TempDir(), name+".cache")
				if err := writeRemoteRuleCache(path, content.data); err != nil {
					t.Fatal(err)
				}
				vehicle := resource.NewHTTPVehicle("", path, "", nil, time.Second, maxRemoteRuleBytes)
				nativeBehavior, _ := P.ParseBehavior(behavior)
				provider := ruleprovider.NewRuleSetProvider(name, nativeBehavior, P.YamlRule, 0, vehicle, nil, nil, rules.ParseRule).(*ruleprovider.RuleSetProvider)
				defer provider.Close()
				if err := provider.Initial(); err != nil {
					t.Fatal(err)
				}
				rendered, err := provider.MarshalJSON()
				if err != nil || bytes.Contains(rendered, []byte(`"ruleCount":0`)) {
					t.Fatalf("Mihomo 未载入规则：%s, %v", rendered, err)
				}
			})
		}
	}
}
