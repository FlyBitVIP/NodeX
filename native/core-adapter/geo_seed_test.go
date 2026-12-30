package coreadapter

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestSeedGeoResourcesPreservesExistingAndPublishesOnlyCompleteFiles(t *testing.T) {
	directory := t.TempDir()
	existing := filepath.Join(directory, "Country.mmdb")
	if err := os.WriteFile(existing, []byte("现有资源"), 0600); err != nil {
		t.Fatal(err)
	}
	corrupt := true
	open := func(name string) (io.ReadCloser, error) {
		if name == "geoip.metadb.gz" {
			t.Fatalf("现有 MMDB 别名被忽略：%s", name)
		}
		var encoded bytes.Buffer
		compressed := gzip.NewWriter(&encoded)
		if _, err := io.WriteString(compressed, name); err != nil {
			t.Fatal(err)
		}
		if err := compressed.Close(); err != nil {
			t.Fatal(err)
		}
		if corrupt && name == "ASN.mmdb.gz" {
			encoded.Truncate(encoded.Len() - 4)
		}
		return io.NopCloser(&encoded), nil
	}
	if err := seedGeoResources(directory, open); err == nil {
		t.Fatal("损坏的离线资源被接受")
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 1 || entries[0].Name() != "Country.mmdb" {
		t.Fatalf("失败后保留了不完整的文件：%v，%v", entries, err)
	}
	corrupt = false
	if err := seedGeoResources(directory, open); err != nil {
		t.Fatal(err)
	}
	for _, resource := range bundledGeoResources() {
		if resource.filename == "geoip.metadb" {
			continue
		}
		raw, readErr := os.ReadFile(filepath.Join(directory, resource.filename))
		if readErr != nil || string(raw) != resource.filename+".gz" {
			t.Fatalf("离线资源未成功写入：%s，%v", resource.filename, readErr)
		}
	}
	if err := seedGeoResources(directory, func(_ string) (io.ReadCloser, error) {
		t.Fatal("再次启动仍读取随包资源")
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	original, readErr := os.ReadFile(existing)
	if readErr != nil || string(original) != "现有资源" {
		t.Fatalf("原有数据库被修改：%v", readErr)
	}
}
