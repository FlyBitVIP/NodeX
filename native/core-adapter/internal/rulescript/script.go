package rulescript

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

type node struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// 只序列化分流用到的字段。即使桥接调用者误传完整配置，也不会把节点账号传进解释器。
type routingConfig struct {
	Groups        []map[string]json.RawMessage          `json:"proxy-groups"`
	Providers     map[string]map[string]json.RawMessage `json:"rule-providers"`
	Rules         []string                              `json:"rules"`
	Nodes         []node                                `json:"proxies"`
	ProviderNames []string                              `json:"proxy-provider-names"`
}

type request struct {
	Source  string           `json:"source"`
	Options map[string]*bool `json:"options"`
	Config  *routingConfig   `json:"config"`
}

var (
	oneInstance  = make(chan struct{}, 1)
	requestSlots = make(chan struct{}, 4)
	optionName   = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,63}$`)
)

func jsLength(text string) int {
	n := 0
	for _, ch := range text {
		n += utf16.RuneLen(ch)
	}
	return n
}

func safeName(text string) bool {
	return strings.TrimSpace(text) != "" && jsLength(text) <= 512 &&
		!strings.ContainsRune(text, ',') && strings.IndexFunc(text, isControl) < 0 &&
		text != "__proto__" && text != "constructor" && text != "prototype"
}

func isControl(r rune) bool { return r < 32 || r == 127 }

const storedURL = `"nodex:stored-routing-url"`
const storedPath = `"nodex:stored-routing-path"`

// 与客户端的同名占位符对应，只有客户端在校验通过后能恢复订阅本身的敏感地址。
func conceal(fields map[string]json.RawMessage, field, placeholder string) {
	if _, exists := fields[field]; exists {
		fields[field] = json.RawMessage(placeholder)
	}
}

func withBudget(ctx context.Context, work func(context.Context) (json.RawMessage, error)) (json.RawMessage, error) {
	// 手动预览可以和订阅更新同时到达。最多四个请求进入队列，只启动一个 WASM。
	select {
	case requestSlots <- struct{}{}:
		defer func() { <-requestSlots }()
	default:
		return nil, errors.New("分流脚本队列已满，请稍后重试")
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	select {
	case oneInstance <- struct{}{}:
		defer func() { <-oneInstance }()
	case <-ctx.Done():
		return nil, errors.New("等待分流脚本执行超时或已取消")
	}
	out, err := work(ctx)
	if ctx.Err() != nil {
		return nil, errors.New("分流脚本执行超时或已取消")
	}
	return out, err
}

// CheckSyntax 在真实运行脚本所用的解析器内只编译源码。校验时不调用脚本或 main。
func CheckSyntax(ctx context.Context, payload string) error {
	if len(payload) > 1<<20 {
		return errors.New("脚本源码过长")
	}
	_, err := withBudget(ctx, func(ctx context.Context) (json.RawMessage, error) {
		var input struct {
			Source *string `json:"source"`
		}
		if err := json.Unmarshal([]byte(payload), &input); err != nil || input.Source == nil || jsLength(*input.Source) > 128*1024 {
			return nil, errors.New("需要有效的 JavaScript 源码，最多 128 Ki 个字符")
		}
		return evaluate(ctx, *input.Source, true)
	})
	return err
}

func Run(ctx context.Context, payload string) (json.RawMessage, error) {
	if len(payload) > 4<<20 {
		return nil, errors.New("分流脚本请求超过 4 MiB 上限")
	}
	return withBudget(ctx, func(ctx context.Context) (json.RawMessage, error) {
		return run(ctx, payload)
	})
}

func run(ctx context.Context, payload string) (json.RawMessage, error) {
	var input request
	if err := json.Unmarshal([]byte(payload), &input); err != nil || input.Config == nil ||
		strings.TrimSpace(input.Source) == "" || jsLength(input.Source) > 128*1024 {
		return nil, errors.New("分流脚本或输入配置无效，脚本最多 128 Ki 个字符")
	}
	if input.Options == nil || len(input.Options) > 64 {
		return nil, errors.New("分流脚本需要有效的布尔选项")
	}
	for key, value := range input.Options {
		if value == nil || !optionName.MatchString(key) || !safeName(key) {
			return nil, errors.New("分流脚本选项名称或类型无效")
		}
	}
	for _, group := range input.Config.Groups {
		conceal(group, "url", storedURL)
	}
	for _, provider := range input.Config.Providers {
		delete(provider, "header")
		delete(provider, "headers")
		conceal(provider, "url", storedURL)
		conceal(provider, "path", storedPath)
	}
	// 使用 JSON.parse 还原数据，避免对象字面量把名为 __proto__ 的键当成原型。
	config, err := json.Marshal(input.Config)
	if err != nil {
		return nil, err
	}
	configLiteral, _ := json.Marshal(string(config))
	options, _ := json.Marshal(input.Options)
	optionsLiteral, _ := json.Marshal(string(options))
	// 脚本只能接触新建的 JS realm。提前捕获序列化函数，结果由 Go 再做边界检查。
	source := `(function(config, options, stringify) {
		const returned = (function() {
` + input.Source + `
			if (typeof main !== "function") throw new TypeError("脚本需要定义 main(config, options)");
			return main(config, options);
		})();
		const result = returned === undefined ? config : returned;
		if (!result || typeof result !== "object" || typeof result.then === "function")
			throw new TypeError("脚本需要同步返回配置");
		return stringify({
			groups: result.groups ?? result["proxy-groups"],
			providers: result.providers ?? result["rule-providers"],
			rules: result.rules
		});
	})(JSON.parse(` + string(configLiteral) + `), JSON.parse(` + string(optionsLiteral) + `), JSON.stringify)`
	raw, err := evaluate(ctx, source, false)
	if err != nil {
		return nil, fmt.Errorf("分流脚本执行失败：%w", err)
	}
	return checkedResult(raw)
}

func checkedResult(raw []byte) (json.RawMessage, error) {
	var result struct {
		Groups    []struct{ Name string }               `json:"groups"`
		Providers map[string]map[string]json.RawMessage `json:"providers"`
		Rules     []*string                             `json:"rules"`
	}
	if err := json.Unmarshal(raw, &result); err != nil || result.Groups == nil || result.Providers == nil || result.Rules == nil ||
		len(result.Groups) > 1500 || len(result.Providers) > 1500 || len(result.Rules) > 15000 {
		return nil, errors.New("脚本需返回有效的 proxy-groups、rule-providers 和 rules")
	}
	for _, group := range result.Groups {
		if !safeName(group.Name) {
			return nil, errors.New("脚本返回的策略组名称无效")
		}
	}
	for name, def := range result.Providers {
		if !safeName(name) || def == nil {
			return nil, errors.New("脚本返回的规则集无效")
		}
	}
	for _, rule := range result.Rules {
		if rule == nil || jsLength(*rule) > 4096 || strings.IndexFunc(*rule, isControl) >= 0 {
			return nil, errors.New("脚本返回的规则过长或包含控制字符")
		}
	}
	// 只允许三个受支持的键出现在桥接响应，即便脚本自行提供了非标准序列化函数。
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || len(fields) != 3 || fields["groups"] == nil || fields["providers"] == nil || fields["rules"] == nil {
		return nil, errors.New("脚本返回了分流之外的字段")
	}
	return raw, nil
}
