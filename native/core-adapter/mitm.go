package coreadapter

import "time"

func (e *Engine) mitmViewLocked(settings mitmSettings) (mitmStatus, error) {
	cert, err := settings.certificateInfo()
	if err != nil {
		return mitmStatus{}, err
	}
	status := mitmStatus{Supported: mitmPlatformSupported, Hosts: settings.Hosts, Certificate: cert}
	if active := e.mitmProxy; active != nil && active.ctx.Err() == nil {
		status.Enabled = true
		status.ProxyAddress = active.listener.Addr().String()
		status.ProxyUser = mitmUser
		status.ProxyPassword = active.password
	}
	return status, nil
}

func (e *Engine) mitmCommandLocked(method, payload string) (any, error) {
	if !mitmPlatformSupported {
		if method == "mitm.get" {
			return mitmStatus{Hosts: []string{}}, nil
		}
		return nil, failure("MITM_UNAVAILABLE", "当前平台暂未启用本机 HTTPS 调试", false)
	}
	// 记录不落盘，也不通过常规内核日志输出。
	switch method {
	case "mitm.records":
		return e.mitmRecords.list(), nil
	case "mitm.clear":
		e.mitmRecords.clear()
		return map[string]bool{"cleared": true}, nil
	}
	var options struct {
		Hosts    *[]string `json:"hosts"`
		Enabled  *bool     `json:"enabled"`
		Renew    bool      `json:"renew"`
		OwnerPID uint32    `json:"ownerPid"`
	}
	if err := decodePayload(payload, &options); err != nil {
		return nil, err
	}
	active := e.mitmProxy != nil && e.mitmProxy.ctx.Err() == nil
	if method == "mitm.set" && options.Enabled != nil && !*options.Enabled {
		// 用户随时可以关闭监听，即使磁盘设置已损坏或被清除。
		if proxy := e.mitmProxy; proxy != nil {
			e.mitmProxy = nil
			proxy.stop()
		}
		active = false
	}
	settings, err := loadMitmSettings(e.dataDir)
	if err != nil {
		return nil, err
	}
	defer func() { clear(settings.ProtectedKey) }()
	switch method {
	case "mitm.configure":
		if active {
			return nil, failure("MITM_RUNNING", "请先停止 HTTPS 调试，再修改域名", false)
		}
		if options.Hosts == nil {
			return nil, failure("INVALID_REQUEST", "请提供 HTTPS 调试域名列表", false)
		}
		settings.Hosts, err = mitmHosts(*options.Hosts)
		if err != nil {
			return nil, err
		}
		if err := saveMitmSettings(e.dataDir, settings); err != nil {
			return nil, err
		}
	case "mitm.certificate":
		if len(settings.Certificate) == 0 || options.Renew {
			if active {
				return nil, failure("MITM_RUNNING", "请先停止 HTTPS 调试，再重新生成证书", false)
			}
			if err := settings.createCertificate(time.Now(), &e.mitmKey); err != nil {
				return nil, failure("MITM_CERTIFICATE", "无法生成 HTTPS 调试证书", true)
			}
			if err := saveMitmSettings(e.dataDir, settings); err != nil {
				return nil, err
			}
		}
		return exportMitmCertificate(e.dataDir, settings)
	case "mitm.set":
		if options.Enabled == nil {
			return nil, failure("INVALID_REQUEST", "请选择开启或关闭 HTTPS 调试", false)
		}
		if *options.Enabled && !active {
			if len(settings.Hosts) == 0 {
				return nil, failure("MITM_NO_HOST", "请先添加需要调试的域名", false)
			}
			cert, signer, err := settings.openCA(time.Now(), &e.mitmKey)
			if err != nil {
				return nil, failure("MITM_CERTIFICATE", "请先生成有效的本机 HTTPS 调试证书", false)
			}
			lease, err := acquireMitmOwnerLease(options.OwnerPID)
			if err != nil {
				return nil, failure("MITM_OWNER", "无法确认桌面客户端仍在运行", true)
			}
			proxy, err := newMitmProxy(settings.Hosts, cert, signer, &e.mitmRecords, mitmTransport())
			if err != nil {
				lease.close()
				return nil, failure("MITM_LISTEN", "无法启动本机 HTTPS 调试代理", true)
			}
			e.mitmProxy = proxy
			lease.watch(proxy.ctx, func() {
				// 调试的生命周期与正在运行的 Mihomo 转发保持独立。
				proxy.stop()
				e.mu.Lock()
				if e.mitmProxy == proxy {
					e.mitmProxy = nil
				}
				e.mu.Unlock()
			})
		}
	}
	return e.mitmViewLocked(settings)
}
