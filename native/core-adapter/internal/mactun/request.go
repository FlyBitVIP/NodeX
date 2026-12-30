// Package mactun 定义普通宿主与 macOS 网络助手之间的受限请求。
package mactun

import (
	"encoding/json"
	"errors"
	"io"
	"net/netip"
)

const (
	IPv4 = "198.18.0.1/30"
	IPv6 = "fdfe:dcba:9876::1/126"
)

// 单条连接只管理一种资源。系统代理请求仅接受本机端口，
// 代理地址由助手指定，客户端无法传入主机、文件名或命令。
type Request struct {
	Exclude   []netip.Prefix `json:",omitempty"`
	ProxyPort uint16         `json:",omitempty"`
}

func ReadRequest(r io.Reader) (Request, error) {
	var req Request
	d := json.NewDecoder(io.LimitReader(r, 32<<10))
	d.DisallowUnknownFields()
	if err := d.Decode(&req); err != nil {
		return Request{}, err
	}
	if req.ProxyPort != 0 {
		if req.Exclude != nil {
			return Request{}, errors.New("不能同时请求系统代理和虚拟网卡")
		}
		return req, nil
	}
	if len(req.Exclude) == 0 || len(req.Exclude) > 512 {
		return Request{}, errors.New("无效的路由排除表")
	}
	for _, p := range req.Exclude {
		if !p.IsValid() || p.Bits() == 0 || p != p.Masked() || p.Addr().Is4In6() {
			return Request{}, errors.New("无效的路由网段")
		}
	}
	return req, nil
}
