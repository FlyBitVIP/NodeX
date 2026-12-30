//go:build linux && !android

package main

import (
	"archive/tar"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"nodex/core-adapter/release"
	"nodex/core-adapter/updater"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func fixture(t *testing.T, root string, build int64) {
	t.Helper()
	must(t, os.MkdirAll(filepath.Join(root, "resources"), 0755))
	manifest := inventory{Build: build, Arch: runtime.GOARCH, Files: map[string]string{}}
	for _, name := range []string{"nodex", "resources/nodex-corehost", "resources/nodex-updater", "resources/app.asar"} {
		payload := []byte(fmt.Sprintf("%s build %d", name, build))
		must(t, os.WriteFile(filepath.Join(root, name), payload, 0755))
		manifest.Files[name] = fmt.Sprintf("%x", sha256.Sum256(payload))
	}
	data, err := json.Marshal(manifest)
	must(t, err)
	must(t, os.WriteFile(filepath.Join(root, inventoryPath), data, 0644))
	must(t, checkBundle(root, build))
}

func TestForeignContentNeverReplaced(t *testing.T) {
	for _, name := range []string{"additional-file", "empty-dir", "symlink", "hardlink", "modified", "missing", "wrong-arch", "wrong-build"} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			root, staged := filepath.Join(base, "current"), filepath.Join(base, "staged")
			fixture(t, root, 1)
			fixture(t, staged, 2)
			app := filepath.Join(root, "resources", "app.asar")
			switch name {
			case "additional-file":
				must(t, os.WriteFile(filepath.Join(root, "custom"), []byte("keep"), 0600))
			case "empty-dir":
				must(t, os.Mkdir(filepath.Join(root, "custom"), 0700))
			case "symlink":
				must(t, os.Symlink(base, filepath.Join(root, "link")))
			case "hardlink":
				must(t, os.Link(app, filepath.Join(base, "copy")))
			case "modified":
				must(t, os.WriteFile(app, []byte("custom"), 0644))
			case "missing":
				must(t, os.Remove(app))
			case "wrong-arch":
				data, err := os.ReadFile(filepath.Join(staged, inventoryPath))
				must(t, err)
				must(t, os.WriteFile(filepath.Join(staged, inventoryPath), bytes.ReplaceAll(data, []byte(runtime.GOARCH), []byte("other")), 0644))
			case "wrong-build":
				fixture(t, staged, 3)
			}
			err := replace(root, staged, 1, update{Build: 2}, filepath.Join(base, "marker"), func(string, time.Duration) error { t.Fatal("unsafe launch"); return nil })
			if err == nil {
				t.Fatal("accepted unsupported tree")
			}
			file, err := os.ReadFile(filepath.Join(root, "nodex"))
			must(t, err)
			if string(file) != "nodex build 1" {
				t.Fatal("overwrote invalid install")
			}
		})
	}
}

func TestAtomicUpdateAndRollback(t *testing.T) {
	for _, fail := range []bool{true, false} {
		base := t.TempDir()
		root, staged, marker := filepath.Join(base, "current"), filepath.Join(base, "staged"), filepath.Join(base, "attempt")
		fixture(t, root, 11)
		fixture(t, staged, 12)
		candidate := update{Build: 12, SHA256: strings.Repeat("b", 64)}
		err := replace(root, staged, 11, candidate, marker, func(dir string, _ time.Duration) error {
			must(t, checkBundle(dir, 12))
			must(t, checkBundle(staged, 11))
			if fail {
				return errors.New("startup failed")
			}
			return nil
		})
		if fail {
			if err == nil {
				t.Fatal("startup failure ignored")
			}
			must(t, checkBundle(root, 11))
			prior, err := os.ReadFile(marker)
			must(t, err)
			if string(prior) != candidate.SHA256 {
				t.Fatal("rollback did not block retries")
			}
		} else {
			must(t, err)
			must(t, checkBundle(root, 12))
			for _, name := range []string{marker, staged} {
				if _, err := os.Lstat(name); !os.IsNotExist(err) {
					t.Fatal("stale file", name)
				}
			}
		}
	}
}

func TestUnsafeArchiveRejected(t *testing.T) {
	for _, entry := range []tar.Header{
		{Name: "../outside"}, {Name: "/tmp/outside"}, {Name: archiveRoot() + "/../outside"}, {Name: "wrong/nodex"},
		{Name: archiveRoot() + "/link", Typeflag: tar.TypeSymlink, Linkname: "/tmp"}, {Name: archiveRoot() + "/hard", Typeflag: tar.TypeLink, Linkname: "/tmp"},
		{Name: archiveRoot() + "/suid", Mode: 04755}, {Name: archiveRoot() + "/pipe", Typeflag: tar.TypeFifo},
	} {
		var out bytes.Buffer
		w := tar.NewWriter(&out)
		must(t, w.WriteHeader(&tar.Header{Name: archiveRoot() + "/", Typeflag: tar.TypeDir, Mode: 0755}))
		must(t, w.WriteHeader(&entry))
		must(t, w.Close())
		if err := unpackTar(&out, t.TempDir()); err == nil {
			t.Fatalf("unsafe entry %s", entry.Name)
		}
	}
}

func TestSignedPackageAndXzExtraction(t *testing.T) {
	base := t.TempDir()
	next := release.Current.Build + 1
	fixture(t, filepath.Join(base, archiveRoot()), next)
	cmd := exec.Command("tar", "-cJf", "-", "-C", base, archiveRoot())
	archive, err := cmd.Output()
	must(t, err)
	digest := fmt.Sprintf("%x", sha256.Sum256(archive))
	public, key, err := ed25519.GenerateKey(nil)
	must(t, err)
	oldPublisher, oldConfig := publisher, updater.PublicConfigBase64
	t.Cleanup(func() { publisher = oldPublisher; updater.PublicConfigBase64 = oldConfig })
	publisher = strings.Repeat("A", 40)
	config, err := json.Marshal(map[string]any{"publicKeys": map[string][]byte{"test": public}})
	must(t, err)
	updater.PublicConfigBase64 = base64.StdEncoding.EncodeToString(config)
	payload, err := json.Marshal(updater.Manifest{
		SchemaVersion: 1, Product: "nodex", Platform: "linux", Arch: runtime.GOARCH, Channel: "stable", Version: "vNext", Build: next,
		PublisherIdentity: publisher, PublishedAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour),
		PackageURL: "https://example.test/nodex.tar.xz", Size: int64(len(archive)), SHA256: digest,
	})
	must(t, err)
	envelope, err := json.Marshal(map[string]any{"keyId": "test", "payload": payload, "signature": ed25519.Sign(key, payload)})
	must(t, err)
	dir := filepath.Join(base, "updates")
	must(t, os.Mkdir(dir, 0700))
	must(t, os.WriteFile(filepath.Join(dir, "pending-manifest.json"), envelope, 0600))
	path := filepath.Join(dir, digest+".tar.xz")
	must(t, os.WriteFile(path, archive, 0600))
	req := request{Directory: base, SHA256: digest}
	info, err := verifiedUpdate(req)
	must(t, err)
	dest := t.TempDir()
	must(t, extract(info.Path, dest, info.SHA256, info.Size))
	must(t, checkBundle(dest, next))
	publisher = strings.Repeat("B", 40)
	if _, err := verifiedUpdate(req); err == nil {
		t.Fatal("wrong publisher")
	}
	publisher = strings.Repeat("A", 40)
	if err := extract(info.Path, t.TempDir(), strings.Repeat("c", 64), info.Size); err == nil {
		t.Fatal("wrong digest")
	}
	archive[len(archive)-1] ^= 1
	must(t, os.WriteFile(path, archive, 0600))
	if _, err := verifiedUpdate(req); err == nil {
		t.Fatal("tampered archive")
	}
}

func TestReadySignalAndEarlyExit(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "nodex")
	must(t, os.WriteFile(binary, []byte("#!/bin/sh\nexit 1\n"), 0755))
	if err := launch(dir, time.Second); err == nil {
		t.Fatal("early exit accepted")
	}
	must(t, os.WriteFile(binary, []byte("#!/usr/bin/python3\nimport os,socket,time\ns=socket.socket(socket.AF_UNIX)\ns.connect('\\0'+os.environ['NODEX_UPDATE_READY'])\ns.sendall(b'ready\\n')\ntime.sleep(.1)\n"), 0755))
	must(t, launch(dir, 3*time.Second))
}
