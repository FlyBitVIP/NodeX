//go:build !windows

package main

import (
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
)

func listenLocal(dataDir string) (net.Listener, error) {
	path := filepath.Join(dataDir, "nodex.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0600); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}

func configureChild(cmd *exec.Cmd) {}

func dialLocal(ctx context.Context, dataDir string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(dataDir, "nodex.sock"))
}
func waitForHostExit(ctx context.Context, pid uint32) error { return nil }
