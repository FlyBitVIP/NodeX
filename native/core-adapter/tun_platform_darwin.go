//go:build darwin && !ios

package coreadapter

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"

	LC "github.com/metacubex/mihomo/listener/config"
	"golang.org/x/sys/unix"

	"nodex/core-adapter/internal/mactun"
)

func receiveMacTun(conn *net.UnixConn, req mactun.Request) (int, error) {
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	defer conn.SetDeadline(time.Time{})
	if err := json.NewEncoder(conn).Encode(req); err != nil {
		return -1, err
	}
	var response [1024]byte
	control := make([]byte, unix.CmsgSpace(4))
	n, oob, flags, _, err := conn.ReadMsgUnix(response[:], control)
	if err != nil {
		return -1, err
	}
	if n != 1 || response[0] != 1 || flags&unix.MSG_CTRUNC != 0 {
		return -1, fmt.Errorf("创建 utun 失败：%s", response[:n])
	}
	messages, err := unix.ParseSocketControlMessage(control[:oob])
	if err != nil || len(messages) != 1 {
		return -1, errors.New("未收到 utun 设备")
	}
	rights, err := unix.ParseUnixRights(&messages[0])
	if err != nil || len(rights) != 1 {
		for _, fd := range rights {
			unix.Close(fd)
		}
		return -1, errors.New("无效的 utun 句柄")
	}
	fd := rights[0]
	unix.CloseOnExec(fd)
	if name, err := unix.GetsockoptString(fd, 2, 2); err != nil || !strings.HasPrefix(name, "utun") || fd <= 0 {
		unix.Close(fd)
		return -1, errors.New("助手返回的设备不是 utun")
	}
	return fd, nil
}

type macTunSession struct {
	listener io.Closer
	control  *net.UnixConn
	ended    chan struct{}
}

func (s *macTunSession) Close() error {
	// 先停数据面，再告知助手撤销临时 DNS 并关闭最后一份设备句柄。
	err := s.listener.Close()
	_ = s.control.CloseWrite()
	select {
	case <-s.ended:
	case <-time.After(3 * time.Second):
		err = errors.Join(err, errors.New("等待临时 TUN 清理超时"))
	}
	s.control.Close()
	return err
}

func (e *Engine) watchMacTun(s *macTunSession) {
	var b [1]byte
	_, _ = s.control.Read(b[:])
	close(s.ended)
	// 正常关闭时避免与持锁的 stopTun 互相等待。助手意外退出时仅清理对应会话，
	// 已重新建立的连接不受影响。
	e.mu.Lock()
	defer e.mu.Unlock()
	tunState.Lock()
	active := tunState.listener == s
	tunState.Unlock()
	if active {
		// 系统代理仍使用本机监听时，仅回收失效的网卡。
		// 仅启用 TUN 时同步停核，以免网卡失效后状态仍显示已连接。
		if e.systemProxy {
			_ = stopTun()
		} else {
			_ = e.stopRuntimeLocked(false)
		}
		e.lastError = "TUN 授权助手意外退出，请重新连接"
		e.appendLog("error", e.lastError)
	}
}

func (e *Engine) openPlatformTun(options LC.Tun, router tunBackend) (io.Closer, error) {
	conn, err := connectMacHelper()
	if err != nil {
		return nil, failure("TUN_START_FAILED", err.Error(), true)
	}
	fd, err := receiveMacTun(conn, mactun.Request{Exclude: options.RouteExcludeAddress})
	if err != nil {
		conn.Close()
		return nil, failure("TUN_START_FAILED", err.Error(), true)
	}
	options.FileDescriptor = fd
	options.MTU, options.AutoDetectInterface, options.AutoRoute = appDefaults.DesktopTunMTU, true, true
	options.DNSMode = "hijack"
	// sing-tun 使用已有的 utun 描述符，不重复配置地址、路由或解析器。
	listener, err := openDesktopTun(options, router)
	if err != nil {
		// 初始化早于 tun.New 失败时描述符仍在宿主手里。不可关闭已被复用的普通 fd。
		if name, lookup := unix.GetsockoptString(fd, 2, 2); lookup == nil && strings.HasPrefix(name, "utun") {
			unix.Close(fd)
		}
		conn.Close()
		return nil, failure("TUN_START_FAILED", "无法接管系统流量："+err.Error(), true)
	}
	s := &macTunSession{listener: listener, control: conn, ended: make(chan struct{})}
	go e.watchMacTun(s)
	return s, nil
}
