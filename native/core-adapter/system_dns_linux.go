//go:build linux && !android

package coreadapter

import (
	"bufio"
	"io"
	"os"
	"strings"
)

func linuxDNSConfig(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var addresses []string
	scanner := bufio.NewScanner(io.LimitReader(f, 256<<10))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) >= 2 && fields[0] == "nameserver" {
			addresses = append(addresses, fields[1])
		}
	}
	return addresses, scanner.Err()
}

func nativeSystemDNS() ([]string, string) {
	return linuxSystemDNS("/etc/resolv.conf", "/run/systemd/resolve")
}

func linuxSystemDNS(path, resolved string) ([]string, string) {
	addresses, err := linuxDNSConfig(path)
	if err == nil && len(addresses) > 0 {
		return addresses, ""
	}
	// 只使用正在运行的 resolved 发布的本地存根，不能把不同接口、不同域的
	// DNS 从上游清单平铺后并发发送，否则企业内网域名可能外泄。
	if info, e := os.Stat(resolved + "/io.systemd.Resolve"); e == nil && info.Mode()&os.ModeSocket != 0 {
		if stub, e := linuxDNSConfig(resolved + "/stub-resolv.conf"); e == nil {
			for _, address := range stub {
				if address == "127.0.0.53" {
					return []string{address}, ""
				}
			}
		}
	}
	switch {
	case os.IsNotExist(err):
		return nil, "系统 DNS 配置缺失，未发现可用的本地解析服务"
	case os.IsPermission(err):
		return nil, "系统 DNS 配置无读取权限"
	case err != nil:
		return nil, "系统 DNS 配置读取失败"
	default:
		return nil, "系统未配置 DNS 服务器"
	}
}
