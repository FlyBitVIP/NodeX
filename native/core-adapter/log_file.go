package coreadapter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

const maxCoreLogBytes = 1 << 20

// 仅初始化/显式清空时创建日志目录和当前文件；迟到的普通日志不能把已删除的
// 配置目录重新创建出来（例如应用卸载或测试隔离目录已经结束生命周期）。
func (e *Engine) initializeLogFiles() error {
	unlock, err := e.lockLogFiles(true)
	if err != nil {
		return err
	}
	defer unlock()
	directory := filepath.Join(e.dataDir, "logs")
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	if info, err := os.Lstat(directory); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("日志目录不是受控普通目录")
	}
	path := filepath.Join(directory, "core.log")
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return fmt.Errorf("日志文件不是普通文件")
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	for _, name := range []string{path + ".1", path} {
		info, err := os.Lstat(name)
		if name != path && os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		counts, err := readLogFileCounts(name, info)
		if err != nil {
			return err
		}
		if name == path {
			e.logDisk = counts
		}
	}
	return nil
}

// 调用方持有 logWriteMu。只落盘已有的脱敏记录；失败原样返回给内部状态，
// 避免递归调用 appendLog，写入失败不影响现有转发。
func (e *Engine) writeLogRecordsLocked(records []LogRecord) error {
	if e.dataDir == "" || len(records) == 0 {
		return nil
	}
	directory := filepath.Join(e.dataDir, "logs")
	if info, err := os.Lstat(directory); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("日志目录不是受控普通目录")
	}
	unlock, err := e.lockLogFiles(false)
	if err != nil {
		return err
	}
	defer unlock()
	path := filepath.Join(directory, "core.log")
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("日志文件不是普通文件")
	}
	counts := e.logDisk
	if !counts.matches(info) {
		counts, err = readLogFileCounts(path, info)
		if err != nil {
			return err
		}
	}
	// 同一批日志只打开一次文件，逐条检查剩余容量，达到轮转阈值时先写完当前文件。
	// 未完整落盘时不发布计数，下次根据磁盘上的实际文件重新核对。
	size := counts.info.Size()
	var batch bytes.Buffer
	fresh := false
	for _, record := range records {
		line, err := json.Marshal(record)
		if err != nil {
			return err
		}
		kind := logBucket(record.Level)
		if size+int64(batch.Len()+len(line)+1) > maxCoreLogBytes || counts.levels[kind] >= perCoreLogFileLimit(kind) {
			if err := appendLogFile(path, batch.Bytes(), fresh); err != nil {
				return err
			}
			if err := rotateLogFile(path); err != nil {
				return err
			}
			batch.Reset()
			size, counts, fresh = 0, logFileCounts{}, true
		}
		batch.Write(line)
		batch.WriteByte('\n')
		counts.levels[kind]++
	}
	if err := appendLogFile(path, batch.Bytes(), fresh); err != nil {
		return err
	}
	counts.info, err = os.Lstat(path)
	if err == nil {
		e.logDisk = counts
	}
	return err
}

func rotateLogFile(path string) error {
	previous := path + ".1"
	if info, err := os.Lstat(previous); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("旧日志文件不是普通文件")
		}
		if err := os.Remove(previous); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	return os.Rename(path, previous)
}

func appendLogFile(path string, data []byte, fresh bool) error {
	if len(data) == 0 {
		return nil
	}
	flags := os.O_WRONLY | os.O_APPEND
	if fresh {
		flags |= os.O_CREATE | os.O_EXCL
	}
	file, err := os.OpenFile(path, flags, 0600)
	if err != nil {
		return err
	}
	_, writeError := file.Write(data)
	closeError := file.Close()
	if writeError != nil {
		return writeError
	}
	return closeError
}

func (e *Engine) clearLogFilesLocked() error {
	if e.dataDir == "" {
		return nil
	}
	unlock, err := e.lockLogFiles(false)
	if err != nil {
		return err
	}
	defer unlock()
	if info, err := os.Lstat(filepath.Join(e.dataDir, "logs")); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("日志目录不是受控普通目录")
	}
	for _, name := range []string{"core.log", "core.log.1"} {
		path := filepath.Join(e.dataDir, "logs", name)
		if info, err := os.Lstat(path); err == nil {
			if !info.Mode().IsRegular() {
				return fmt.Errorf("日志文件不是普通文件")
			}
			if name == "core.log" {
				if err := os.Truncate(path, 0); err != nil {
					return err
				}
			} else if err := os.Remove(path); err != nil {
				return err
			}
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	e.logDisk = logFileCounts{}
	return nil
}
