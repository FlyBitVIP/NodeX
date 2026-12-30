package coreadapter

import (
	"bytes"
	"fmt"
	"sync"
)

type plainHandshakePhase uint8

const (
	plainStart plainHandshakePhase = iota
	httpWaitResponse
	socksWaitMethod
	socksSendCredentials
	socksWaitAuth
	socksSendConnect
	socksWaitConnect
	plainAccepted
	plainDone
)

// 仅用于单次官方 HTTP/SOCKS5 明文适配器握手。服务端方向最多留存 12 字节的状态前缀。
// 用户名、密码、Authorization 值、目标请求和响应内容不进入诊断事件或缓存。
type plainHandshakeWire struct {
	mu       sync.Mutex
	emit     protocolEmitter
	http     bool
	phase    plainHandshakePhase
	prefix   [12]byte
	size     int
	httpAuth bool
}

func (w *plainHandshakeWire) inspect(outbound bool, data []byte) {
	if len(data) == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.phase == plainDone || w.phase == plainAccepted {
		return
	}
	if outbound {
		w.sent(data)
		return
	}
	switch w.phase {
	case httpWaitResponse:
		// HTTP/1.1 后的状态码足以识别 407。不读取状态说明或响应头。
		if w.collect(data, 12) && bytes.HasPrefix(w.prefix[:], []byte("HTTP/1.")) &&
			w.prefix[8] == ' ' && asciiDigit(w.prefix[9]) && asciiDigit(w.prefix[10]) && asciiDigit(w.prefix[11]) {
			code := int(w.prefix[9]-'0')*100 + int(w.prefix[10]-'0')*10 + int(w.prefix[11]-'0')
			switch code {
			case 200:
				w.phase = plainAccepted
				w.emit.event("protocol", "running", "HTTP 代理已返回 200，内核正在读取 CONNECT 应答头")
			case 407:
				w.phase = plainDone
				w.emit.event("authentication", "error", "HTTP 代理返回 407，要求代理身份验证")
			default:
				w.phase = plainDone
				w.emit.event("protocol", "error", fmt.Sprintf("HTTP CONNECT 被拒绝，代理返回 %d", code))
			}
		}
	case socksWaitMethod:
		if !w.collect(data, 2) {
			return
		}
		if w.prefix[0] != 5 {
			w.phase = plainDone
			w.emit.event("protocol", "error", "代理应答的版本不是 SOCKS5")
			return
		}
		switch w.prefix[1] {
		case 0:
			w.phase = socksSendConnect
			w.emit.event("protocol", "running", "SOCKS5 服务端选择免认证")
		case 2:
			w.phase = socksSendCredentials
			w.emit.event("authentication", "running", "SOCKS5 服务端选择用户名和密码认证")
		default:
			w.phase = plainDone
			w.emit.event("authentication", "error", fmt.Sprintf("SOCKS5 认证方法不匹配，服务端返回 0x%02x", w.prefix[1]))
		}
	case socksWaitAuth:
		if !w.collect(data, 2) {
			return
		}
		if w.prefix[0] != 1 {
			w.phase = plainDone
			w.emit.event("authentication", "error", "SOCKS5 用户名密码认证应答版本异常")
		} else if w.prefix[1] != 0 {
			w.phase = plainDone
			w.emit.event("authentication", "error", fmt.Sprintf("SOCKS5 服务端拒绝凭据，状态码 0x%02x", w.prefix[1]))
		} else {
			w.phase = socksSendConnect
			w.emit.event("authentication", "ok", "SOCKS5 服务端已确认凭据，状态码 0x00")
		}
	case socksWaitConnect:
		if !w.collect(data, 3) {
			return
		}
		if w.prefix[0] != 5 || w.prefix[2] != 0 {
			w.phase = plainDone
			w.emit.event("protocol", "error", "SOCKS5 CONNECT 应答头格式错误")
		} else if code := w.prefix[1]; code != 0 {
			w.phase = plainDone
			reasons := [...]string{"", "一般性错误", "规则禁止连接", "网络不可达", "主机不可达", "连接被拒绝", "TTL 超时", "不支持该命令", "不支持该地址类型"}
			reason := "未知错误"
			if int(code) < len(reasons) {
				reason = reasons[code]
			}
			w.emit.event("protocol", "error", fmt.Sprintf("SOCKS5 CONNECT 被拒绝，REP 0x%02x（%s）", code, reason))
		} else {
			w.phase = plainAccepted
			w.emit.event("protocol", "running", "SOCKS5 CONNECT 收到 REP 0x00，内核正在读取绑定地址")
		}
	}
}

func asciiDigit(c byte) bool { return c >= '0' && c <= '9' }

// 调用方持锁。网络分片可以将版本、认证状态或 HTTP 状态码拆成多次 Read。
func (w *plainHandshakeWire) collect(data []byte, n int) bool {
	w.size += copy(w.prefix[w.size:n], data)
	return w.size == n
}

func (w *plainHandshakeWire) sent(data []byte) {
	switch w.phase {
	case plainStart:
		if w.http && bytes.HasPrefix(data, []byte("CONNECT ")) {
			w.phase = httpWaitResponse
			w.emit.event("protocol", "running", "已向 HTTP 代理发送 CONNECT，等待代理应答")
			// 仅比较头名称，凭据字段值完全跳过。
			for line := range bytes.SplitSeq(data, []byte("\r\n")) {
				key, _, found := bytes.Cut(line, []byte(":"))
				if found && bytes.EqualFold(key, []byte("Proxy-Authorization")) {
					w.httpAuth = true
					w.emit.event("authentication", "running", "CONNECT 已携带代理授权头，等待代理应答")
					break
				}
			}
		} else if !w.http && len(data) == 3 && data[0] == 5 && data[1] == 1 {
			w.phase = socksWaitMethod
			w.emit.event("protocol", "running", fmt.Sprintf("已发送 SOCKS5 方法协商，提供 0x%02x，等待服务端选择", data[2]))
		}
	case socksSendCredentials:
		// 仅检查 RFC 1929 的固定版本字节，不读取用户名和密码。
		if data[0] == 1 {
			w.phase, w.size = socksWaitAuth, 0
			w.emit.event("authentication", "running", "已发送 SOCKS5 凭据，等待服务端认证应答")
		}
	case socksSendConnect:
		if len(data) >= 3 && data[0] == 5 && data[1] == 1 && data[2] == 0 {
			w.phase, w.size = socksWaitConnect, 0
			w.emit.event("protocol", "running", "已向 SOCKS5 服务端发送 CONNECT，等待转发应答")
		}
	}
}

func (w *plainHandshakeWire) finish(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	phase := w.phase
	w.phase = plainDone
	if phase == plainAccepted && err == nil {
		if w.http {
			w.emit.event("protocol", "ok", "HTTP CONNECT 200 应答头已完整读取")
			if w.httpAuth {
				w.emit.event("authentication", "ok", "代理接受了本次携带授权头的 CONNECT 请求")
			}
		} else {
			w.emit.event("protocol", "ok", "SOCKS5 CONNECT 应答及绑定地址已完整读取，REP 0x00")
		}
	} else if err != nil {
		switch phase {
		case socksWaitMethod:
			w.emit.event("protocol", "error", "连接结束前未收到完整的 SOCKS5 方法选择应答")
		case socksSendCredentials, socksWaitAuth:
			w.emit.event("authentication", "error", "未能完成 SOCKS5 认证交换，未取得服务端的认证结论")
		case socksWaitConnect, httpWaitResponse, plainAccepted:
			w.emit.event("protocol", "error", "连接结束前未收到完整有效的 CONNECT 应答")
		}
	}
}
