package coreadapter

import (
	"encoding/json"
	"fmt"
)

// RuntimeHandoff 只在受保护的宿主 IPC 或加密恢复记录中使用，不能输出到日志或公开给 JS。
type RuntimeHandoff struct {
	Start           StartOptions      `json:"start"`
	AllowLAN        bool              `json:"allowLan"`
	SystemProxy     bool              `json:"systemProxy"`
	Selections      map[string]string `json:"selections"`
	AppliedSettings CoreSettings      `json:"appliedSettings"`
}

func (e *Engine) ExportHandoff() (RuntimeHandoff, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.exportHandoffLocked()
}

func (e *Engine) exportHandoffLocked() (RuntimeHandoff, error) {
	if e.state != "running" || e.sourceConfig == "" {
		return RuntimeHandoff{}, failure("NOT_RUNNING", "请先选择订阅并连接，再开启虚拟网卡", false)
	}
	port, tun := e.port, tunActive()
	return RuntimeHandoff{Start: StartOptions{Config: e.sourceConfig, CustomOverride: e.appliedSettings.profileText(), Revision: e.revision, ProfileID: e.traffic.profile, Mode: e.mode, Port: &port, Tun: &tun, LocalRuleCount: e.localRuleCount, DisabledRuleIndices: e.disabledRoutingIndicesLocked()}, AllowLAN: e.allowLAN, SystemProxy: e.systemProxy, Selections: restorableSelections(), AppliedSettings: e.appliedSettings}, nil
}

// RestoreHandoff 只恢复已应用的参数，不提交待确认的设置。
func (e *Engine) RestoreHandoff(value RuntimeHandoff) (any, error) {
	return e.restoreHandoff(value, false)
}

// 仅新宿主完成 ValidateHandoff 后调用，避免停旧后重复占用隔离校验预算。
func (e *Engine) RestoreValidatedHandoff(value RuntimeHandoff) (any, error) {
	return e.restoreHandoff(value, true)
}

func (e *Engine) restoreHandoff(value RuntimeHandoff, validated bool) (any, error) {
	value.AppliedSettings.Overrides = stripRetiredOverrides(value.AppliedSettings.Overrides)
	if err := validateSettings(value.AppliedSettings); err != nil {
		return nil, err
	}
	if err := e.startHandoff(value, validated); err != nil {
		return nil, err
	}
	if value.SystemProxy {
		var result struct {
			OK    bool      `json:"ok"`
			Error *APIError `json:"error"`
		}
		_ = json.Unmarshal([]byte(e.Invoke("core.systemProxy", `{"enabled":true}`)), &result)
		if !result.OK {
			if result.Error != nil {
				return nil, result.Error
			}
			return nil, fmt.Errorf("恢复系统代理失败")
		}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.snapshotLocked(), nil
}

func (e *Engine) startHandoff(value RuntimeHandoff, validated bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state == "running" {
		return failure("ALREADY_RUNNING", "目标核心已在运行，未覆盖配置", false)
	}
	e.allowLAN = value.AllowLAN
	value.Start.settingsOverride = &value.AppliedSettings
	value.Start.validatedHandoff = validated
	value.Start.Selections = value.Selections
	_, err := e.startLocked(value.Start)
	return err
}

func HostReply(data any, err error) string { return encodeReply(data, err) }

// 隔离校验期间旧宿主继续转发，校验失败不影响现有服务。
func (e *Engine) ValidateHandoff(value RuntimeHandoff) error {
	value.AppliedSettings.Overrides = stripRetiredOverrides(value.AppliedSettings.Overrides)
	if err := validateSettings(value.AppliedSettings); err != nil {
		return err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.dataDir == "" {
		return failure("NOT_INITIALIZED", "内核尚未初始化", false)
	}
	port := e.port
	if value.Start.Port != nil {
		port = *value.Start.Port
	}
	settings, err := settingsWithProfile(value.AppliedSettings, value.Start.CustomOverride)
	if err != nil {
		return err
	}
	data, _, err := e.normalizeSettings(value.Start.Config, value.Start.Mode, value.AllowLAN, port, settings)
	if err != nil {
		return err
	}
	if e.validator != nil {
		return e.validator(data)
	}
	return validateNormalized(data)
}

// 仅宿主记录交接失败，不向 JS 暴露任意修改状态的命令。
func (e *Engine) RecordHostFailure(err error) {
	if err == nil {
		return
	}
	e.mu.Lock()
	e.lastError = redactLog(err.Error())
	e.mu.Unlock()
	e.appendLog("error", redactLog(err.Error()))
}
