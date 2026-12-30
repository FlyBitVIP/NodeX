package coreadapter

import (
	"crypto/rand"
	"crypto/sha256"
	"strings"
	"time"
)

// 单次请求携带完整配置，批量请求只在 prepare 时提交配置。
// 同批次的后续请求使用随机标识，防止版本号相同的订阅读取彼此的合成结果。
const (
	previewBatchLimit = 4
	previewBatchIdle  = 2 * time.Minute
)

type previewBatch struct {
	config        *preparedPreviewConfig
	revision, url string
	timeout       int
	dns           previewBatchDNS
	expires       time.Time
	timer         *time.Timer
}

func (memo *previewConfigMemo) openBatch(options previewDelayOptions, config *preparedPreviewConfig) (string, error) {
	memo.mu.Lock()
	defer memo.mu.Unlock()
	if memo.batches == nil {
		memo.batches = make(map[string]*previewBatch)
	}
	if len(memo.batches) >= previewBatchLimit {
		return "", failure("PREVIEW_BUSY", "独立测速批次已满，请稍后重试", true)
	}
	id := rand.Text()
	batch := &previewBatch{config: config, revision: options.Revision, url: options.URL, timeout: options.Timeout, expires: time.Now().Add(previewBatchIdle)}
	memo.batches[id] = batch
	// 界面进程异常退出也有界回收。避免为每个节点创建或重置定时器。
	batch.timer = time.AfterFunc(previewBatchIdle, func() {
		memo.mu.Lock()
		defer memo.mu.Unlock()
		if memo.batches[id] != batch {
			return
		}
		if remaining := time.Until(batch.expires); remaining > 0 {
			batch.timer.Reset(remaining)
			return
		}
		delete(memo.batches, id)
	})
	return id, nil
}

func (memo *previewConfigMemo) lookupBatch(options previewDelayOptions, settings []byte, physicalDNS []string) (*previewBatch, error) {
	memo.mu.Lock()
	defer memo.mu.Unlock()
	batch := memo.batches[options.BatchID]
	now := time.Now()
	if batch != nil && (now.After(batch.expires) || batch.config.key.settings != sha256.Sum256(settings) ||
		batch.config.key.dns != strings.Join(physicalDNS, "\x00")) {
		batch.timer.Stop()
		delete(memo.batches, options.BatchID)
		batch = nil
	}
	if batch == nil || options.Revision != batch.revision || options.URL != batch.url || options.Timeout != batch.timeout {
		return nil, failure("STALE_OPERATION", "独立测速批次已失效，请重新测速", true)
	}
	batch.expires = now.Add(previewBatchIdle)
	return batch, nil
}

func (memo *previewConfigMemo) releaseBatch(id string) {
	memo.mu.Lock()
	defer memo.mu.Unlock()
	if batch := memo.batches[id]; batch != nil {
		batch.timer.Stop()
		delete(memo.batches, id)
	}
}

// 即使物理 DNS 或设置切换后又切回原值，也不能继续使用旧批次内的地址。
func (memo *previewConfigMemo) invalidateBatches() {
	memo.mu.Lock()
	defer memo.mu.Unlock()
	memo.clearBatchesLocked()
}

func (memo *previewConfigMemo) clearBatchesLocked() {
	memo.batchEpoch.Add(1)
	for _, batch := range memo.batches {
		batch.timer.Stop()
	}
	memo.batches = nil
}
