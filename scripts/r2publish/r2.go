package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"
	"go.yaml.in/yaml/v3"
)

const r2CacheControl = "no-store, max-age=0"

type r2Config struct {
	bucket          string
	endpoint        string
	accessKeyID     string
	secretAccessKey string
	sessionToken    string
}

var (
	r2AccountPattern = regexp.MustCompile(`^[a-fA-F0-9]{32}$`)
	r2BucketPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)
)

func readR2Config(path string) (r2Config, error) {
	file, err := os.Open(path)
	if err != nil {
		return r2Config{}, errors.New("无法读取程序旁的 r2.yaml")
	}
	defer file.Close()
	info, err := file.Stat()
	const maxConfigBytes = 64 << 10
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxConfigBytes {
		return r2Config{}, errors.New("r2.yaml 必须是普通文件且大小不超过 64 KiB")
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxConfigBytes+1))
	if err != nil || len(raw) > maxConfigBytes {
		return r2Config{}, errors.New("无法读取 r2.yaml，或文件超过 64 KiB")
	}
	return parseR2Config(raw)
}

func parseR2Config(raw []byte) (r2Config, error) {
	// 配置不接受 YAML 别名、重复字段或多文档，解析错误不回显原文。
	decoder := yaml.NewDecoder(bytes.NewReader(raw))
	var document yaml.Node
	if decoder.Decode(&document) != nil || len(document.Content) != 1 ||
		document.Content[0].Kind != yaml.MappingNode || document.Content[0].Tag != "!!map" {
		return r2Config{}, errors.New("r2.yaml 必须是有效的 YAML 键值表")
	}
	var trailing yaml.Node
	if decoder.Decode(&trailing) != io.EOF {
		return r2Config{}, errors.New("r2.yaml 只能包含一个 YAML 文档")
	}
	fields := make(map[string]string, 5)
	entries := document.Content[0].Content
	for i := 0; i < len(entries); i += 2 {
		key, value := entries[i], entries[i+1]
		if key.Kind != yaml.ScalarNode || key.Tag != "!!str" {
			return r2Config{}, errors.New("r2.yaml 包含不支持的字段")
		}
		switch key.Value {
		case "account_id", "bucket", "access_key_id", "secret_access_key", "session_token":
		default:
			return r2Config{}, errors.New("r2.yaml 包含不支持的字段")
		}
		if _, exists := fields[key.Value]; exists || value.Kind != yaml.ScalarNode || value.Tag != "!!str" {
			return r2Config{}, fmt.Errorf("r2.yaml 中的 %s 必须是唯一的字符串字段", key.Value)
		}
		fields[key.Value] = strings.TrimSpace(value.Value)
	}
	for _, key := range []string{"account_id", "bucket", "access_key_id", "secret_access_key", "session_token"} {
		value := fields[key]
		if (key != "session_token" && value == "") ||
			strings.IndexFunc(value, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
			return r2Config{}, fmt.Errorf("请正确填写 r2.yaml 中的 %s", key)
		}
	}
	account := fields["account_id"]
	if !r2AccountPattern.MatchString(account) {
		return r2Config{}, errors.New("r2.yaml 中的 account_id 必须是 32 位十六进制账号 ID")
	}
	bucket := fields["bucket"]
	if !r2BucketPattern.MatchString(bucket) {
		return r2Config{}, errors.New("r2.yaml 中的 bucket 名称无效")
	}
	return r2Config{
		bucket:          bucket,
		endpoint:        "https://" + strings.ToLower(account) + ".r2.cloudflarestorage.com",
		accessKeyID:     fields["access_key_id"],
		secretAccessKey: fields["secret_access_key"],
		sessionToken:    fields["session_token"],
	}, nil
}

func newR2Client(config r2Config) *s3.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 45 * time.Second
	return s3.New(s3.Options{
		BaseEndpoint:               aws.String(config.endpoint),
		Region:                     "auto",
		UsePathStyle:               true,
		Credentials:                credentials.NewStaticCredentialsProvider(config.accessKeyID, config.secretAccessKey, config.sessionToken),
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
		HTTPClient: &http.Client{
			Transport: transport,
			// 凭据和安装包仅发送到由账号 ID 确定的 R2 端点。
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	})
}

type r2Client interface {
	HeadObject(context.Context, *s3.HeadObjectInput, ...func(*s3.Options)) (*s3.HeadObjectOutput, error)
	GetObject(context.Context, *s3.GetObjectInput, ...func(*s3.Options)) (*s3.GetObjectOutput, error)
	PutObject(context.Context, *s3.PutObjectInput, ...func(*s3.Options)) (*s3.PutObjectOutput, error)
}

type remoteObject struct {
	etag, contentType, cacheControl, sha256 string
	size                                    int64
	current                                 bool
}

func (remote *remoteObject) matches(item releaseFile) bool {
	return remote != nil && remote.size == item.Size && remote.contentType == item.ContentType &&
		remote.cacheControl == r2CacheControl && remote.sha256 == item.SHA256
}

func r2Status(err error) int {
	var response interface{ HTTPStatusCode() int }
	if errors.As(err, &response) {
		return response.HTTPStatusCode()
	}
	return 0
}

func r2Missing(err error) bool {
	var api smithy.APIError
	if errors.As(err, &api) {
		switch api.ErrorCode() {
		case "NoSuchKey":
			return true
		case "NoSuchBucket":
			return false
		}
	}
	return r2Status(err) == http.StatusNotFound
}

func r2Error(key string, err error) error {
	if errors.Is(err, context.Canceled) {
		return fmt.Errorf("已取消 R2 操作：%s", key)
	}
	switch status := r2Status(err); status {
	case http.StatusConflict, http.StatusPreconditionFailed:
		return fmt.Errorf("R2 文件已被其他任务改动：%s。请结束并行任务后重新同步", key)
	case 0:
		return fmt.Errorf("R2 操作失败：%s（连接或签名错误）", key)
	default:
		// SDK 错误可能带有授权请求信息，只显示 HTTP 状态和已验证的固定对象名称。
		return fmt.Errorf("R2 操作失败：%s（HTTP %d）", key, status)
	}
}

func headR2Object(ctx context.Context, client r2Client, bucket, key string) (*remoteObject, error) {
	result, err := client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: aws.String(bucket), Key: aws.String(key)})
	if r2Missing(err) {
		return nil, nil
	}
	if err != nil {
		return nil, r2Error(key, err)
	}
	return &remoteObject{
		etag: aws.ToString(result.ETag), size: aws.ToInt64(result.ContentLength),
		contentType: aws.ToString(result.ContentType), cacheControl: aws.ToString(result.CacheControl), sha256: result.Metadata["sha256"],
	}, nil
}

func readRemoteManifest(ctx context.Context, client r2Client, bucket string, item releaseFile, config publicConfig) (*remoteObject, error) {
	result, err := client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(bucket), Key: aws.String(item.Key)})
	if r2Missing(err) {
		return nil, nil
	}
	if err != nil {
		return nil, r2Error(item.Key, err)
	}
	if result.Body == nil {
		return nil, fmt.Errorf("R2 清单缺少内容：%s", item.Key)
	}
	defer result.Body.Close()
	size := aws.ToInt64(result.ContentLength)
	if size < 1 || size > maxManifestBytes {
		return nil, fmt.Errorf("R2 清单大小无效：%s", item.Key)
	}
	raw, err := io.ReadAll(io.LimitReader(result.Body, size+1))
	if err != nil || int64(len(raw)) != size {
		return nil, fmt.Errorf("R2 清单响应不完整：%s", item.Key)
	}
	manifest, err := verifyManifest(raw, item.Key, config, true)
	if err != nil {
		return nil, fmt.Errorf("R2 清单验证失败：%s", item.Key)
	}
	if manifest.Build > item.Build {
		return nil, fmt.Errorf("R2 上的构建号高于本地，已停止发布：%s", item.Key)
	}
	remote := &remoteObject{
		etag: aws.ToString(result.ETag), size: size,
		contentType: aws.ToString(result.ContentType), cacheControl: aws.ToString(result.CacheControl), sha256: result.Metadata["sha256"],
	}
	sum := sha256.Sum256(raw)
	remote.current = remote.matches(item) && hex.EncodeToString(sum[:]) == item.SHA256
	return remote, nil
}

func uploadR2Object(ctx context.Context, client r2Client, bucket string, item releaseFile, remote *remoteObject) error {
	input := s3.PutObjectInput{
		Bucket: aws.String(bucket), Key: aws.String(item.Key), ContentLength: aws.Int64(item.Size),
		ContentMD5: aws.String(item.MD5), ContentType: aws.String(item.ContentType),
		CacheControl: aws.String(r2CacheControl), Metadata: map[string]string{"sha256": item.SHA256},
	}
	switch {
	case remote == nil:
		input.IfNoneMatch = aws.String("*")
	case remote.etag == "":
		return fmt.Errorf("R2 未提供对象 ETag，无法安全覆盖：%s", item.Key)
	default:
		input.IfMatch = aws.String(remote.etag)
	}
	if item.Bytes != nil {
		input.Body = bytes.NewReader(item.Bytes)
	} else {
		file, size, err := openReleaseFile(filepath.Dir(item.Path), filepath.Base(item.Path), item.Size)
		if err != nil {
			return fmt.Errorf("无法重新打开预检通过的发布文件：%s", item.Key)
		}
		defer file.Close()
		if size != item.Size {
			return fmt.Errorf("发布文件在预检后大小发生变化：%s", item.Key)
		}
		input.Body = file
	}
	if _, err := client.PutObject(ctx, &input); err != nil {
		return r2Error(item.Key, err)
	}
	return nil
}

func publishRelease(ctx context.Context, client r2Client, bucket string, plan releasePlan, config publicConfig, logf func(string, ...any)) (updated, skipped int, err error) {
	// 所有平台的构建号和对象状态通过检查后才允许写入，防止版本回退。
	manifests := make([]*remoteObject, len(plan.Manifests))
	for i, item := range plan.Manifests {
		manifests[i], err = readRemoteManifest(ctx, client, bucket, item, config)
		if err != nil {
			return
		}
	}
	artifacts := make([]*remoteObject, len(plan.Artifacts))
	for i, item := range plan.Artifacts {
		artifacts[i], err = headR2Object(ctx, client, bucket, item.Key)
		if err != nil {
			return
		}
	}
	publish := func(item releaseFile, remote *remoteObject, current bool) error {
		if current {
			logf("已同步 %s", item.Key)
			skipped++
			return nil
		}
		logf("上传 %s", item.Key)
		if err := uploadR2Object(ctx, client, bucket, item, remote); err != nil {
			return err
		}
		updated++
		return nil
	}
	verifyStored := func(item releaseFile) error {
		stored, err := headR2Object(ctx, client, bucket, item.Key)
		if err != nil {
			return err
		}
		if !stored.matches(item) {
			return fmt.Errorf("R2 存储校验失败：%s", item.Key)
		}
		return nil
	}
	for i, item := range plan.Artifacts {
		if err = publish(item, artifacts[i], artifacts[i].matches(item)); err != nil {
			return
		}
	}
	// 安装包与分离签名均完成校验后才更新 JSON，避免清单指向上传失败的包。
	for _, item := range plan.Artifacts {
		if err = verifyStored(item); err != nil {
			return
		}
	}
	for i, item := range plan.Manifests {
		remote := manifests[i]
		if err = publish(item, remote, remote != nil && remote.current); err != nil {
			return
		}
		if err = verifyStored(item); err != nil {
			return
		}
	}
	return
}
