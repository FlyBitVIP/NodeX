package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
)

// 程序内置更新地址和 Ed25519 公钥，运行时从本地 YAML 读取 R2 凭据。
var publicConfigBase64 string

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	err := run(ctx, os.Args[1:], func(format string, args ...any) { fmt.Printf(format+"\n", args...) })
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "发布失败：", err)
	}
	// 仅在无参数启动的独立控制台中等待回车，以便查看发布结果。
	if len(os.Args) == 1 && standaloneConsole() {
		fmt.Print("按 Enter 关闭窗口…")
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
	}
	if err != nil {
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, logf func(string, ...any)) error {
	dryRun := false
	if len(args) == 1 {
		switch args[0] {
		case "--dry-run":
			dryRun = true
		case "--help", "-h":
			logf("双击 nodex-r2-publish.exe 即可发布。命令行加 --dry-run 仅执行本地校验。")
			return nil
		default:
			return errors.New("只支持 --dry-run 和 --help")
		}
	} else if len(args) != 0 {
		return errors.New("只支持 --dry-run 和 --help")
	}

	self, err := os.Executable()
	if err != nil {
		return errors.New("无法定位发布程序")
	}
	dist := filepath.Dir(self)
	config, err := readR2Config(filepath.Join(dist, "r2.yaml"))
	if err != nil {
		return err
	}
	publicBytes, err := base64.StdEncoding.DecodeString(publicConfigBase64)
	if err != nil || len(publicBytes) == 0 {
		return errors.New("发布程序缺少有效的更新公钥配置，请重新编译")
	}
	keys, err := parsePublicConfig(publicBytes)
	if err != nil {
		return err
	}

	// 打包与上传共用发布锁，上传期间发布目录内的文件保持一致。
	lock := dist + ".release.lock"
	if err := os.Mkdir(lock, 0700); err != nil {
		if errors.Is(err, os.ErrExist) {
			return errors.New("有打包或发布任务正在使用 dist，请稍后重试")
		}
		return errors.New("无法创建 dist 发布锁")
	}
	defer os.Remove(lock)

	logf("正在核对本地安装包和签名清单…")
	plan, err := prepareRelease(dist, keys)
	if err != nil {
		return err
	}
	if dryRun {
		for _, group := range [][]releaseFile{plan.Artifacts, plan.Manifests} {
			for _, file := range group {
				logf("%s", file.Key)
			}
		}
		logf("本地预检通过，共 %d 个产物和 %d 份清单。", len(plan.Artifacts), len(plan.Manifests))
		return nil
	}
	logf("正在核对 R2 上已有的版本…")
	updated, skipped, err := publishRelease(ctx, newR2Client(config), config.bucket, plan, keys, logf)
	if err != nil {
		return err
	}
	logf("R2 同步完成，更新 %d 个文件，跳过 %d 个已同步文件。", updated, skipped)
	return nil
}
