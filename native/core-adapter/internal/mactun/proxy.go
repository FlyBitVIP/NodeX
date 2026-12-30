package mactun

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

// 每条代理连接只接收一次开启请求。之后宿主只能通知还原，无法追加新的配置。
// 空字符串表示成功，非空字符串携带系统错误，避免关闭失败时 UI 误报已还原。
func (s *Sessions) ServeProxy(conn net.Conn, port uint16, open func(uint16) (io.Closer, error)) error {
	replies := json.NewEncoder(conn)
	release, err := s.Reserve(false, true)
	if err != nil {
		return replies.Encode(err.Error())
	}
	proxy, err := open(port)
	if err != nil {
		release()
		return replies.Encode(err.Error())
	}
	err = replies.Encode("")
	if err == nil {
		_ = conn.SetDeadline(time.Time{})
	}
	for err == nil {
		var request [1]byte
		if _, err = io.ReadFull(conn, request[:]); err != nil {
			break
		}
		if restoreErr := proxy.Close(); restoreErr != nil {
			// 正常关闭失败时保留所有权，允许用户再次点击关闭。
			err = replies.Encode(restoreErr.Error())
			continue
		}
		release()
		return replies.Encode("")
	}
	// 宿主崩溃、断开或开启回执发送失败，都要恢复接管前的设置。
	defer release()
	return proxy.Close()
}

type ProxySession struct {
	conn    net.Conn
	replies chan error
	done    chan struct{}
}

// StartProxy 接管已经通过双方身份验证和版本握手的套接字。
func StartProxy(conn net.Conn, port uint16) (*ProxySession, error) {
	if err := json.NewEncoder(conn).Encode(Request{ProxyPort: port}); err != nil {
		conn.Close()
		return nil, err
	}
	decoder := json.NewDecoder(conn)
	var message string
	if err := decoder.Decode(&message); err != nil {
		conn.Close()
		return nil, fmt.Errorf("读取系统代理设置结果失败：%w", err)
	}
	if message != "" {
		conn.Close()
		return nil, errors.New(message)
	}
	_ = conn.SetDeadline(time.Time{})
	session := &ProxySession{conn: conn, replies: make(chan error, 1), done: make(chan struct{})}
	go session.readReplies(decoder)
	return session, nil
}

// 由唯一读协程等待关闭确认，同时监视助手意外退出。通知不能依赖内核操作锁。
func (s *ProxySession) readReplies(decoder *json.Decoder) {
	defer close(s.done)
	defer close(s.replies)
	defer s.conn.Close()
	for {
		var message string
		if decoder.Decode(&message) != nil {
			return
		}
		if message == "" {
			s.replies <- nil
			return
		}
		s.replies <- errors.New(message)
	}
}

func (s *ProxySession) Done() <-chan struct{} { return s.done }

// 由内核在持锁时串行调用。恢复超时则断开控制连接，交由助手按 EOF 清理。
func (s *ProxySession) Close() error {
	_ = s.conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := s.conn.Write([]byte{0}); err != nil {
		s.conn.Close()
		return err
	}
	err, ok := <-s.replies
	if !ok {
		return errors.New("未收到系统代理恢复确认")
	}
	if err != nil {
		_ = s.conn.SetDeadline(time.Time{})
	}
	return err
}
