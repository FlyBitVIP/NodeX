package coreadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime"
	"time"
)

// 定时更新与手动更新共用下载和校验。批量更新完再应用，避免手机为同一轮更新重建两次内核。
func (e *Engine) startGeoSchedulerLocked(hours int) {
	e.stopGeoSchedulerLocked()
	if hours < 1 {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.geoUpdateCancel = cancel
	go func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				e.appendLog("warning", "地理资源定时更新异常，现有服务保持运行")
			}
		}()
		ticker := time.NewTicker(time.Duration(hours) * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				for _, geo := range geoResources() {
					if ctx.Err() != nil {
						return
					}
					payload, _ := json.Marshal(map[string]string{"id": "geo:" + geo.name})
					if _, err := e.updateResourceWithActivation(string(payload), false); err != nil {
						e.appendLog("warning", fmt.Sprintf("地理资源 %s 自动更新失败：%s", geo.name, redactLog(err.Error())))
					}
				}
				if runtime.GOOS == "android" || runtime.GOOS == "ios" {
					e.mu.Lock()
					if ctx.Err() == nil {
						if err := e.activateMobileGeoLocked(); err != nil {
							e.appendLog("warning", fmt.Sprintf("应用地理资源失败：%s", redactLog(err.Error())))
						}
					}
					e.mu.Unlock()
				}
			}
		}
	}()
}

func (e *Engine) stopGeoSchedulerLocked() {
	if e.geoUpdateCancel != nil {
		e.geoUpdateCancel()
		e.geoUpdateCancel = nil
	}
}
