package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"

	"github.com/rogpeppe/go-internal/lockedfile"
	"github.com/rogpeppe/go-internal/renameio"
)

type logFileCounts struct {
	info   os.FileInfo
	levels [len(logLimits)]int
}

// Windows 的 startup.log 会在内核启动前记录宿主信息和 RN 异常。
// 为该文件预留配额，保证所有应用日志文件合计也满足逐级上限。
func perCoreLogFileLimit(kind int) int {
	total := logLimits[kind]
	if runtime.GOOS == "windows" {
		switch kind {
		case infoLogs:
			total -= 20
		case warningLogs, errorLogs:
			total -= 50
		}
	}
	return total / 2
}

// 控制界面和隧道扩展可能共享目录。跨进程锁保护计数读取、文件轮转与清理。
func (e *Engine) lockLogFiles(create bool) (func(), error) {
	flags := os.O_RDWR
	if create {
		flags |= os.O_CREATE
	}
	// 迟到的内核事件可能与卸载或测试目录回收并发，普通写入不能重建锁文件。
	file, err := lockedfile.OpenFile(filepath.Join(e.dataDir, ".core-log.lock"), flags, 0600)
	if err != nil {
		return nil, err
	}
	return func() { _ = file.Close() }, nil
}

func (c *logFileCounts) matches(info os.FileInfo) bool {
	return c.info != nil && c.info.Size() == info.Size() && c.info.ModTime().Equal(info.ModTime()) && os.SameFile(c.info, info)
}

// 当前与上一份文件各占一半条数配额。升级时自后向前保留各等级最新记录，
// 同时继续遵守原文件大小上限。只在启动或发现另一个宿主改变文件时重新核对。
func readLogFileCounts(path string, info os.FileInfo) (logFileCounts, error) {
	var counts logFileCounts
	if !info.Mode().IsRegular() {
		return counts, fmt.Errorf("日志文件不是普通文件")
	}
	file, err := os.Open(path)
	if err != nil {
		return counts, err
	}
	start := max(0, info.Size()-maxCoreLogBytes)
	data, err := io.ReadAll(io.NewSectionReader(file, start, maxCoreLogBytes))
	closeErr := file.Close()
	if err != nil {
		return counts, err
	}
	if closeErr != nil {
		return counts, closeErr
	}
	lines := bytes.SplitAfter(data, []byte{'\n'})
	changed := start != 0
	for i := len(lines) - 1; i >= 0; i-- {
		line := lines[i]
		if len(line) == 0 {
			continue
		}
		var record struct {
			Level *string `json:"level"`
		}
		if i == 0 && start != 0 || line[len(line)-1] != '\n' || json.Unmarshal(line, &record) != nil || record.Level == nil {
			lines[i], changed = nil, true
			continue
		}
		kind := logBucket(*record.Level)
		if counts.levels[kind] == perCoreLogFileLimit(kind) {
			lines[i], changed = nil, true
			continue
		}
		counts.levels[kind]++
	}
	if changed {
		if err := renameio.WriteFile(path, bytes.Join(lines, nil)); err != nil {
			return counts, err
		}
		info, err = os.Lstat(path)
		if err != nil {
			return counts, err
		}
	}
	counts.info = info
	return counts, nil
}
