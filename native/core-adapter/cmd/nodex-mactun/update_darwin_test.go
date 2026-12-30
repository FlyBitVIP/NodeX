//go:build darwin && !ios

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"nodex/core-adapter/internal/mactun"
)

func updatePacket(version, size uint32, payload []byte) *bytes.Reader {
	header := mactun.UpdateHeader(version, size)
	return bytes.NewReader(append(header[:], payload...))
}

func TestMacTunUpdateRejectsInvalidPackages(t *testing.T) {
	dir := t.TempDir()
	dest := filepath.Join(dir, "existing")
	old := []byte("original")
	if err := os.WriteFile(dest, old, 0755); err != nil {
		t.Fatal(err)
	}
	revision := mactun.Revision()
	hello := mactun.Hello(revision)
	if v, err := mactun.ReadHello(bytes.NewReader(hello[:])); err != nil || v != revision {
		t.Fatal("版本握手失败")
	}
	hello[0] = 'X'
	if _, err := mactun.ReadHello(bytes.NewReader(hello[:])); err == nil {
		t.Fatal("接受了未知协议")
	}
	for name, packet := range map[string]*bytes.Reader{
		"重复版本": updatePacket(revision, 1, []byte{1}),
		"旧版本":  updatePacket(revision-1, 1, []byte{1}),
		"空文件":  updatePacket(revision+1, 0, nil),
		"超长文件": updatePacket(revision+1, mactun.MaxUpdate+1, nil),
		"内容截断": updatePacket(revision+1, 3, []byte{1}),
		"伪造文件": updatePacket(revision+1, 3, []byte("abc")),
	} {
		if err := installSignedUpdate(packet, dest); err == nil {
			t.Fatalf("错误接受%s", name)
		}
		data, err := os.ReadFile(dest)
		if err != nil || !bytes.Equal(data, old) {
			t.Fatal("原助手被改动")
		}
		if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
			t.Fatal("升级临时文件残留")
		}
	}
}

// 发布测试在普通用户临时目录完成，不覆盖系统助手；只传入同证书签署的下一版本样本。
func TestMacTunSignedReplacement(t *testing.T) {
	path := os.Getenv("NODEX_TEST_NEXT_SIGNED_HELPER")
	if path == "" {
		t.Skip("需提供下一版本的已签名助手")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	v := mactun.Revision() + 1
	dest := filepath.Join(t.TempDir(), "test-helper")
	if err = os.WriteFile(dest, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	if err = installSignedUpdate(updatePacket(v+1, uint32(len(data)), data), dest); err == nil {
		t.Fatal("接受了伪报的版本号")
	}
	changed := bytes.Clone(data)
	changed[len(data)/2] ^= 1
	if err = installSignedUpdate(updatePacket(v, uint32(len(changed)), changed), dest); err == nil {
		t.Fatal("接受了签名后被篡改的文件")
	}
	if wrong := os.Getenv("NODEX_TEST_OTHER_SIGNER"); wrong != "" {
		other, err := os.ReadFile(wrong)
		if err != nil {
			t.Fatal(err)
		}
		if err = installSignedUpdate(updatePacket(v, uint32(len(other)), other), dest); err == nil {
			t.Fatal("接受了其他签名")
		}
	}
	if err = installSignedUpdate(updatePacket(v, uint32(len(data)), data), dest); err != nil {
		t.Fatal(err)
	}
	installed, err := os.ReadFile(dest)
	if err != nil || !bytes.Equal(installed, data) || !verifyHelper(dest, v) {
		t.Fatal("新助手验证失败")
	}
}
