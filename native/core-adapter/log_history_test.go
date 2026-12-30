package coreadapter

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"testing"
)

func TestLogFileQuotasIncludeHostAndBothCoreFiles(t *testing.T) {
	// Windows 宿主的启动日志单独占用各等级的配额。
	var host [len(logLimits)]int
	if runtime.GOOS == "windows" {
		host[infoLogs], host[warningLogs], host[errorLogs] = 20, 50, 50
	}
	for kind, maximum := range [...]int{3000, 1000, 500, 500, 200} {
		if got := perCoreLogFileLimit(kind)*2 + host[kind]; got != maximum {
			t.Fatalf("等级 %d 的文件合计配额 %d，应为 %d", kind, got, maximum)
		}
	}
}

func TestLogHistoryKeepsLatestOfEachLevel(t *testing.T) {
	var history logHistory
	levels := [...]string{"debug", "info", "warning", "error", "future"}
	for n := 0; n < 3240; n++ {
		for kind, level := range levels {
			if n%2 == 0 && kind == warningLogs {
				level = " WARN "
			}
			if kind == unknownLogs {
				level += strconv.Itoa(n)
			}
			history.add(LogRecord{Level: level, Time: "same", Message: strconv.Itoa(n)})
		}
	}
	page := history.page(0, 0, 6000)
	var counts [len(logLimits)]int
	var previousID uint64
	for _, record := range page.Rows {
		kind := logBucket(record.Level)
		if record.ID <= previousID || record.Message != strconv.Itoa(3240-logLimits[kind]+counts[kind]) {
			t.Fatalf("分级保留或跨级到达顺序错误: %+v", record)
		}
		counts[kind]++
		previousID = record.ID
	}
	if counts != [...]int{3000, 1000, 500, 500, 200} || page.More {
		t.Fatal(counts)
	}
}

func TestLogPagesKeepSnapshotBoundaryAcrossAppendAndClear(t *testing.T) {
	engine := &Engine{dataDir: t.TempDir()}
	for n := 0; n < 290; n++ {
		engine.logs.add(LogRecord{Level: "info", Message: strconv.Itoa(n)})
	}
	read := func(after, through uint64) logPage {
		t.Helper()
		got, err := engine.invoke("logs.get", fmt.Sprintf(`{"pageSize":999,"after":%d,"through":%d}`, after, through))
		if err != nil {
			t.Fatal(err)
		}
		return got.(logPage)
	}
	first := read(0, 0)
	engine.logs.add(LogRecord{Level: "warning", Message: "后到"})
	second := read(first.Next, first.Through)
	last := read(second.Next, first.Through)
	if len(first.Rows) != 128 || !first.More || first.Next != 128 || len(second.Rows) != 128 || second.Rows[0].ID != 129 || last.More || len(last.Rows) != 34 || last.Next != 290 {
		t.Fatalf("分页边界不正确 %v/%v/%v", first.Next, second.Next, last.Next)
	}
	engine.logs.clear()
	engine.logs.add(LogRecord{Level: "error", Message: "新窗口"})
	if old := read(first.Next, first.Through); old.More || len(old.Rows) != 0 {
		t.Fatal("清空前游标读到了新记录", old)
	}
	if got := read(0, 0); len(got.Rows) != 1 || got.Rows[0].ID <= first.Through {
		t.Fatal("清空后的序号被复用", got)
	}
}

func TestLogFilesEnforceRetentionAcrossMigrationAndSharedHosts(t *testing.T) {
	directory := t.TempDir()
	logDir := filepath.Join(directory, "logs")
	if err := os.Mkdir(logDir, 0700); err != nil {
		t.Fatal(err)
	}
	var legacy bytes.Buffer
	for i := 0; i < 350; i++ {
		fmt.Fprintf(&legacy, "{\"level\":\"warn\",\"message\":\"%d\"}\n", i)
	}
	legacy.WriteString("{partial")
	for _, name := range []string{"core.log", "core.log.1"} {
		if err := os.WriteFile(filepath.Join(logDir, name), legacy.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
	}
	first, second := &Engine{dataDir: directory}, &Engine{dataDir: directory}
	for _, engine := range []*Engine{first, second} {
		if err := engine.initializeLogFiles(); err != nil {
			t.Fatal(err)
		}
	}
	total := func() (counts [len(logLimits)]int) {
		for _, name := range []string{"core.log", "core.log.1"} {
			file, err := os.Open(filepath.Join(logDir, name))
			if err != nil {
				t.Fatal(err)
			}
			scanner := bufio.NewScanner(file)
			for scanner.Scan() {
				var record LogRecord
				if err := json.Unmarshal(scanner.Bytes(), &record); err != nil {
					t.Fatal(err)
				}
				counts[logBucket(record.Level)]++
			}
			if err := scanner.Err(); err != nil {
				t.Fatal(err)
			}
			file.Close()
		}
		return counts
	}
	if got := total(); got[warningLogs] != perCoreLogFileLimit(warningLogs)*2 {
		t.Fatalf("旧版本文件未按级别裁剪: %+v", got)
	}
	var wg sync.WaitGroup
	for _, engine := range []*Engine{first, second} {
		wg.Go(func() {
			for i := 0; i < 290; i++ {
				engine.appendLog("warn", "并行警告")
				engine.appendLog("error", "并行错误")
			}
		})
	}
	wg.Wait()
	if first.logFileError != "" || second.logFileError != "" {
		t.Fatal(first.logFileError, second.logFileError)
	}
	got := total()
	for _, kind := range []int{warningLogs, errorLogs} {
		if got[kind] > perCoreLogFileLimit(kind)*2 || got[kind] < perCoreLogFileLimit(kind) {
			t.Fatalf("共享目录中的分级配额不正确: %+v", got)
		}
	}
}

func TestLogFilesLateRecordCannotRecreateRemovedFiles(t *testing.T) {
	engine := &Engine{dataDir: t.TempDir()}
	if err := engine.initializeLogFiles(); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(engine.dataDir, "logs", "core.log"), filepath.Join(engine.dataDir, ".core-log.lock")} {
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		engine.appendLog("debug", "迟到的事件")
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("迟到日志重建文件 %s: %v", path, err)
		}
	}
}
