package updater

import (
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
)

type transferStatus struct {
	Active        bool   `json:"active"`
	ReceivedBytes int64  `json:"receivedBytes"`
	TotalBytes    int64  `json:"totalBytes"`
	Route         string `json:"route,omitempty"`
}

type downloadProgress struct {
	id     string
	mu     sync.Mutex
	status transferStatus
}

// installLock 串行处理文件写入。进度快照单独加锁，轮询无需等待下载。
var activeDownload atomic.Pointer[downloadProgress]

func downloadID(payload string) (string, error) {
	var input struct {
		ID string `json:"id"`
	}
	if payload == "" {
		return "", nil
	}
	if len(payload) > 4096 || json.Unmarshal([]byte(payload), &input) != nil || len(input.ID) > 96 {
		return "", errors.New("更新下载标识无效")
	}
	for _, c := range input.ID {
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '-' && c != '_' && c != '.' {
			return "", errors.New("更新下载标识无效")
		}
	}
	return input.ID, nil
}

func Progress(payload string) string {
	id, err := downloadID(payload)
	if err != nil {
		return result(nil, err)
	}
	progress := activeDownload.Load()
	if id == "" || progress == nil || progress.id != id {
		return result(transferStatus{}, nil)
	}
	progress.mu.Lock()
	status := progress.status
	progress.mu.Unlock()
	return result(status, nil)
}

func (p *downloadProgress) startAttempt(route string, total int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	// 回退使用新的连接和临时文件，下载进度也从零开始。
	p.status = transferStatus{Active: true, TotalBytes: total, Route: route}
}

func (p *downloadProgress) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.status.ReceivedBytes = min(p.status.TotalBytes, p.status.ReceivedBytes+int64(len(data)))
	return len(data), nil
}
