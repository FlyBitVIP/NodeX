package coreadapter

import (
	"encoding/json"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestNormalizeOwnsDangerousPlatformSettings(t *testing.T) {
	input := `mixed-port: 9999
external-controller: 0.0.0.0:9998
external-ui-url: https://untrusted.invalid/code.zip
script: {code: forbidden}
tun: {enable: true, file-descriptor: 30}
ntp: {enable: true, write-to-system: true}
proxy-providers:
  test:
    type: http
    url: https://example.com/nodes
    path: ../../system-proxy-backup.json
rules: [MATCH,DIRECT]
`
	buf, hash, err := normalizeConfig(input, "rule", false)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := yaml.Unmarshal(buf, &raw); err != nil {
		t.Fatal(err)
	}
	if raw["mixed-port"] != 7890 || raw["bind-address"] != "127.0.0.1" {
		t.Fatalf("平台监听未被接管：%s", buf)
	}
	for _, key := range []string{"external-controller", "external-ui-url", "script"} {
		if _, ok := raw[key]; ok {
			t.Errorf("未去除 %s", key)
		}
	}
	provider := raw["proxy-providers"].(map[string]any)["test"].(map[string]any)
	if !strings.HasPrefix(provider["path"].(string), "providers/") || strings.Contains(provider["path"].(string), "..") {
		t.Fatal("provider 路径未隔离")
	}
	buf2, hash2, err := normalizeConfig(input, "rule", false)
	if err != nil || string(buf) != string(buf2) || hash != hash2 {
		t.Fatal("同一候选配置未获得稳定内容哈希")
	}
	_, roundtripHash, err := normalizeConfig(string(buf), "rule", false)
	if err != nil || roundtripHash != hash {
		t.Fatal("成功快照再次归一化发生语义漂移")
	}
}

func TestInvalidInputDoesNotReachCore(t *testing.T) {
	for _, input := range []string{"", "[]", "a: [", "mode: rule\n---\nmode: global", "mode: rule\nmode: global", "proxy-providers: {x: {type: file, path: secrets}}"} {
		if _, _, err := normalizeConfig(input, "rule", false); err == nil {
			t.Errorf("应拒绝：%q", input)
		}
	}
	var payload StartOptions
	for _, input := range []string{`{"config":"a"} true`, `{"config":12}`, `[1]`} {
		if err := decodePayload(input, &payload); err == nil {
			t.Errorf("应拒绝 JSON：%s", input)
		}
	}
}

func TestUninitializedAndUnknownRepliesAreStructured(t *testing.T) {
	e := NewEngine()
	var reply Reply
	if err := json.Unmarshal([]byte(e.Invoke("core.snapshot", "{}")), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.OK || reply.Error == nil || reply.Error.Code != "NOT_INITIALIZED" {
		t.Fatalf("错误协议不正确：%+v", reply)
	}
	if err := e.Initialize(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	reply = Reply{}
	if err := json.Unmarshal([]byte(e.Invoke("records.get", `{"kind":"unknown"}`)), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.OK || reply.Error == nil || reply.Error.Code != "UNSUPPORTED_CAPABILITY" {
		t.Fatalf("未知记录类型应返回能力错误：%+v", reply)
	}
}
