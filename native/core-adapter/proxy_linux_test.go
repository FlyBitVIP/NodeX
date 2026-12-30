//go:build linux && !android

package coreadapter

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func testLinuxProxyCommand(values *linuxProxyValues, reject func(index int, value string) bool, writes *[]linuxProxyKey) linuxProxyCommand {
	return func(action string, key linuxProxyKey, value string) (string, error) {
		for index, candidate := range linuxProxyKeys {
			if candidate != key {
				continue
			}
			switch action {
			case "get":
				return values[index], nil
			case "writable":
				return "true", nil
			case "set":
				if reject != nil && reject(index, value) {
					return "", errors.New("backend unavailable")
				}
				values[index] = value
				*writes = append(*writes, key)
				return "", nil
			}
		}
		return "", errors.New("unknown setting")
	}
}

func TestLinuxSystemProxyRestoreRespectsExternalChanges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "proxy-backup.json")
	previous := linuxProxyValues{"'auto'", "'http.example'", "8080", "true", "'https.example'", "8443", "'socks.example'", "1080", "''", "0"}
	values := previous
	var writes []linuxProxyKey
	command := testLinuxProxyCommand(&values, nil, &writes)
	if err := enableLinuxProxy(path, 7890, command); err != nil {
		t.Fatal(err)
	}
	if writes[len(writes)-1] != linuxProxyKeys[0] || values[0] != "'manual'" || values[2] != "7890" || values[7] != "0" {
		t.Fatalf("未按端点先于模式的顺序启用 GNOME 代理：%+v", values)
	}
	values[4], values[5] = "'other.example'", "1080"
	if err := restoreLinuxProxy(path, command); err != nil {
		t.Fatal(err)
	}
	want := previous
	want[0], want[4], want[5] = "'manual'", "'other.example'", "1080"
	if !reflect.DeepEqual(values, want) {
		t.Fatalf("没有区分 Nodex 写入和值已被外部改变的设置：got %+v want %+v", values, want)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("成功恢复后旧代理备份仍然存在")
	}
}

func TestLinuxSystemProxyPartialWriteRestoresPriorState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "proxy-backup.json")
	previous := linuxProxyValues{"'none'", "''", "0", "false", "''", "0", "''", "0", "''", "0"}
	values := previous
	var writes []linuxProxyKey
	command := testLinuxProxyCommand(&values, func(index int, value string) bool { return index == 5 && value == "7890" }, &writes)
	if err := enableLinuxProxy(path, 7890, command); err == nil {
		t.Fatal("后端写入失败被当作成功")
	}
	if values != previous {
		t.Fatalf("写入失败后没有还原之前的所有字段：got %+v want %+v", values, previous)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("完成回退后不应继续保留事务文件")
	}
}

func TestLinuxSystemProxyPreservesWholeEditedEndpoint(t *testing.T) {
	for _, tc := range []struct {
		name  string
		index int
		value string
	}{
		{"port", 2, "8888"},
		{"port-back-to-original", 2, "8080"},
		{"host", 1, "'other.example'"},
		{"authentication", 3, "true"},
		{"https", 5, "8888"},
		{"socks", 6, "'localhost'"},
		{"ftp", 9, "2121"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := linuxProxyJournal(t.TempDir())
			previous := linuxProxyValues{"'none'", "''", "8080", "true", "'tls.example'", "8443", "'proxy.example'", "1080", "'ftp.example'", "21"}
			values := previous
			var writes []linuxProxyKey
			command := testLinuxProxyCommand(&values, nil, &writes)
			if err := enableLinuxProxy(path, 7890, command); err != nil {
				t.Fatal(err)
			}
			values[tc.index] = tc.value
			want := previous
			want[0] = values[0]
			for index, key := range linuxProxyKeys {
				if key.section == linuxProxyKeys[tc.index].section {
					want[index] = values[index]
				}
			}
			if err := restoreLinuxProxy(path, command); err != nil {
				t.Fatal(err)
			}
			if values != want {
				t.Fatalf("用户改动与旧代理字段混合：得到 %v，期望 %v", values, want)
			}
		})
	}
}

func TestLinuxSystemProxyInterruptedRestoreResumesOnlyOwnedEndpoints(t *testing.T) {
	path := linuxProxyJournal(t.TempDir())
	values := linuxProxyValues{"'auto'", "''", "8080", "false", "'tls.example'", "8443", "''", "0", "''", "0"}
	want := values
	var writes []linuxProxyKey
	fail := false
	command := testLinuxProxyCommand(&values, func(index int, value string) bool {
		return fail && index == 5 && value == "8443"
	}, &writes)
	if err := enableLinuxProxy(path, 7890, command); err != nil {
		t.Fatal(err)
	}
	// 用户仅把 HTTP 端口改回原值。恢复 HTTPS 时在写完主机、写入端口前被中断。
	values[2] = "8080"
	want[0], want[1] = values[0], values[1]
	fail = true
	if err := restoreLinuxProxy(path, command); err == nil || values[4] != want[4] || values[5] != "7890" {
		t.Fatalf("未进入恢复中断场景：%v，%v", err, values)
	}
	fail = false
	if err := restoreLinuxProxy(path, command); err != nil {
		t.Fatal(err)
	}
	if values != want {
		t.Fatalf("重试时覆盖了用户修改或遗漏恢复字段：得到 %v，期望 %v", values, want)
	}
}
