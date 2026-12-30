package coreadapter

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	P "github.com/metacubex/mihomo/constant/provider"
	ruleprovider "github.com/metacubex/mihomo/rules/provider"
)

const ruleSetPageSize = 100

type ruleSetContentPage struct {
	Name      string   `json:"name"`
	Behavior  string   `json:"behavior"`
	Format    string   `json:"format"`
	Source    string   `json:"source"`
	Entries   []string `json:"entries"`
	Count     int      `json:"count"`
	Offset    int      `json:"offset"`
	UpdatedAt string   `json:"updatedAt,omitempty"`
}

func readBoundedRuleCache(path string) ([]byte, time.Time, error) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxRemoteRuleBytes {
		return nil, time.Time{}, errors.New("规则集缓存不存在或超过 16 MiB")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, time.Time{}, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxRemoteRuleBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxRemoteRuleBytes {
		return nil, time.Time{}, errors.New("规则集缓存内容无效")
	}
	return data, info.ModTime(), nil
}

func ruleSetTextEntries(data []byte, behavior, format string) ([]string, error) {
	data = bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	if !utf8.Valid(data) {
		return nil, errors.New("规则集缓存不是有效的 UTF-8 文本")
	}
	lines := strings.Split(string(data), "\n")
	if format == "yaml" {
		var entries []string
		for _, line := range lines {
			if first := strings.TrimSpace(line); first != "" && !strings.HasPrefix(first, "#") {
				if first == "payload:" || first == "rules:" {
					entries = remoteBlockRules(lines, first)
				}
				break
			}
		}
		if entries == nil {
			var err error
			entries, err = remoteYAMLRules(data)
			if err != nil {
				return nil, err
			}
		}
		lines = entries
	}
	entries, _, err := classifyRemoteRules(lines, behavior)
	return entries, err
}

func (page *ruleSetContentPage) fillText(entries []string) {
	page.Count = len(entries)
	page.Offset = min(page.Offset, page.Count)
	page.Entries = append(page.Entries, entries[page.Offset:min(page.Offset+ruleSetPageSize, page.Count)]...)
}

type ruleSetMRSWriter struct {
	page *ruleSetContentPage
}

func (writer ruleSetMRSWriter) Write(data []byte) (int, error) {
	// Mihomo 的官方 MRS 文本导出为每条规则调用一次 fmt.Fprintln。
	page := writer.page
	if page.Count >= page.Offset && len(page.Entries) < ruleSetPageSize {
		page.Entries = append(page.Entries, string(bytes.TrimSuffix(data, []byte{'\n'})))
	}
	page.Count++
	return len(data), nil
}

func (page *ruleSetContentPage) fillCache(data []byte) error {
	if page.Format == "mrs" {
		format, err := inspectRemoteMRS(data, true)
		if err != nil || format != page.Behavior {
			return errors.New("缓存中的 MRS 与规则类型不一致")
		}
		behavior, err := P.ParseBehavior(page.Behavior)
		if err != nil {
			return err
		}
		// 官方解码能还原域名通配模式和 CIDR 列表。按页保留结果，避免传输整个文件。
		if err := ruleprovider.ConvertToMrs(data, behavior, P.MrsRule, ruleSetMRSWriter{page}); err != nil {
			return errors.New("无法解码规则集 MRS 缓存")
		}
		page.Offset = min(page.Offset, page.Count)
		return nil
	}
	entries, err := ruleSetTextEntries(data, page.Behavior, page.Format)
	if err != nil {
		return err
	}
	page.fillText(entries)
	return nil
}

func (e *Engine) readRemoteRuleContents(payload string) (any, error) {
	var query struct {
		remoteRuleRequest
		Offset int `json:"offset"`
	}
	if err := decodePayload(payload, &query); err != nil {
		return nil, err
	}
	if query.Offset < 0 || !validRemoteRuleScope(query.ProfileID) || query.Name == "" ||
		query.BuiltIn && (!validBuiltInRuleRequest(query.remoteRuleRequest) || len(query.Fallback) > 512) {
		return nil, failure("INVALID_REMOTE_RULE", "无效的规则集内容查询", false)
	}
	if _, err := P.ParseBehavior(query.Behavior); err != nil {
		return nil, failure("INVALID_REMOTE_RULE", "无效的规则集类型", false)
	}
	if _, err := P.ParseRuleFormat(query.Format); query.Format == "" || err != nil {
		return nil, failure("INVALID_REMOTE_RULE", "无效的规则集格式", false)
	}
	headers, err := remoteRuleHeaders(query.Headers)
	if err != nil {
		return nil, failure("INVALID_REMOTE_RULE", "无效的规则集请求头", false)
	}
	path, err := query.cachePath(headers)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	dataDir := remoteRuleDataDir(e.dataDir)
	e.mu.Unlock()
	if dataDir == "" {
		return nil, failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	page := ruleSetContentPage{Name: query.Name, Behavior: query.Behavior, Format: query.Format,
		Offset: query.Offset, Entries: make([]string, 0, ruleSetPageSize)}
	data, updatedAt, err := readBoundedRuleCache(filepath.Join(dataDir, path))
	if err != nil && query.ProfileID != "" && !query.BuiltIn {
		query.ProfileID = ""
		if legacy, keyErr := query.cachePath(headers); keyErr == nil {
			data, updatedAt, err = readBoundedRuleCache(filepath.Join(dataDir, legacy))
		}
	}
	if err == nil {
		if err := page.fillCache(data); err == nil {
			page.Source, page.UpdatedAt = "cache", updatedAt.UTC().Format(time.RFC3339Nano)
			return page, nil
		} else if !query.BuiltIn {
			return nil, failure("INVALID_REMOTE_RULE_CONTENT", "规则集缓存无法解析，请手动更新后重试", true)
		}
	}
	if !query.BuiltIn {
		return nil, failure("REMOTE_RULE_CACHE_MISSING", "规则集尚未下载，请先手动更新", true)
	}
	page.Source = "bundle"
	page.fillText(query.Fallback)
	return page, nil
}
