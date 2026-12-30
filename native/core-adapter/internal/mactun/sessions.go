package mactun

import (
	"errors"
	"sync"
)

// 两个开关可同时工作，但同一资源只有一个所有者。升级必须独占两项，
// 防止替换助手时中断已交付的网卡或丢失待恢复的系统代理。
type Sessions struct {
	mu            sync.Mutex
	tunnel, proxy bool
}

func (s *Sessions) Reserve(tunnel, proxy bool) (func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if tunnel && s.tunnel || proxy && s.proxy {
		return nil, errors.New("其他 Nodex 会话正在使用该网络功能")
	}
	s.tunnel = s.tunnel || tunnel
	s.proxy = s.proxy || proxy
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if tunnel {
			s.tunnel = false
		}
		if proxy {
			s.proxy = false
		}
	}, nil
}
