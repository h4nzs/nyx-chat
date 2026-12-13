// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
	"github.com/signalapp/keytransparency/db"
)

const (
	snapshotPrefix      = "kt-snapshot-"
	snapshotSuffix      = ".tar.gz"
	manifestName        = "latest.json"
	defaultSnapshotKeep = 7
)

type snapshotManifest struct {
	File             string `json:"file"`
	CreatedAt        string `json:"createdAt"`
	TreeSize         uint64 `json:"treeSize"`
	Root             string `json:"root"`
	Bytes            int64  `json:"bytes"`
	AuditorName      string `json:"auditorName,omitempty"`
	AuditorTreeSize  uint64 `json:"auditorTreeSize,omitempty"`
	AuditorTimestamp int64  `json:"auditorTimestamp,omitempty"`
}

type snapshotter struct {
	cfg    *transparency.PrivateConfig
	store  db.TransparencyStore
	dbFile string
	mu     *sync.Mutex
	dir    string
	keep   int

	nowFn    func() time.Time
	copyTree func(src, dst string) error
	logf     func(format string, args ...any)
}

func newestAuditorHead(tree *transparency.Tree) (string, *db.AuditorTreeHead) {
	var (
		bestName string
		bestHead *db.AuditorTreeHead
	)
	for name, head := range tree.AuditorHeads() {
		if head == nil {
			continue
		}
		if bestHead == nil || head.Timestamp > bestHead.Timestamp ||
			(head.Timestamp == bestHead.Timestamp && name < bestName) {
			bestName, bestHead = name, head
		}
	}
	return bestName, bestHead
}

func newSnapshotter(cfg *transparency.PrivateConfig, store db.TransparencyStore, dbFile string, mu *sync.Mutex, dir string, keep int) *snapshotter {
	if keep <= 0 {
		keep = defaultSnapshotKeep
	}
	return &snapshotter{
		cfg:      cfg,
		store:    store,
		dbFile:   dbFile,
		mu:       mu,
		dir:      dir,
		keep:     keep,
		nowFn:    time.Now,
		copyTree: copyDirectory,
		logf:     func(format string, args ...any) { fmt.Printf("[kt-query-v2] "+format+"\n", args...) },
	}
}

func (s *snapshotter) runOnce(ctx context.Context) (snapshotManifest, error) {
	var manifest snapshotManifest

	if err := ctx.Err(); err != nil {
		return manifest, err
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return manifest, fmt.Errorf("siapkan direktori snapshot: %w", err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	liveTree, err := transparency.NewTree(s.cfg, s.store)
	if err != nil {
		return manifest, fmt.Errorf("bangun pohon hidup: %w", err)
	}
	liveHead := liveTree.GetTransparencyTreeHead()
	if liveHead == nil {
		return manifest, fmt.Errorf("tree head hilang")
	}
	liveRoot, err := liveTree.GetLogTree().GetRoot(liveHead.TreeSize)
	if err != nil {
		return manifest, fmt.Errorf("ambil root hidup: %w", err)
	}

	auditorName, auditorHead := newestAuditorHead(liveTree)
	if s.cfg.Mode == transparency.ThirdPartyAuditing && auditorHead == nil {
		// Warn, do not abort: this archive then needs the auditor to run first.
		s.logf("PERINGATAN: snapshot tanpa auditor head — auditor belum menandatangani head; " +
			"pemulihan dari arsip ini memerlukan auditor berjalan lebih dulu (docs/39 §39.5d)")
	}

	stamp := s.nowFn().UTC()
	copyDir := filepath.Join(s.dir, "in-progress")
	if err := os.RemoveAll(copyDir); err != nil {
		return manifest, fmt.Errorf("bersihkan direktori kerja: %w", err)
	}
	if err := s.copyTree(s.dbFile, copyDir); err != nil {
		_ = os.RemoveAll(copyDir)
		return manifest, fmt.Errorf("salin basis data: %w", err)
	}

	copyStore, err := db.NewLDBTransparencyStore(copyDir)
	if err != nil {
		_ = os.RemoveAll(copyDir)
		return manifest, fmt.Errorf("buka salinan: %w", err)
	}
	copyTree, err := transparency.NewTree(s.cfg, copyStore)
	if err != nil {
		_ = os.RemoveAll(copyDir)
		return manifest, fmt.Errorf("bangun pohon salinan: %w", err)
	}
	copyHead := copyTree.GetTransparencyTreeHead()
	if copyHead == nil {
		_ = os.RemoveAll(copyDir)
		return manifest, fmt.Errorf("tree head salinan hilang")
	}
	copyRoot, err := copyTree.GetLogTree().GetRoot(copyHead.TreeSize)
	if err != nil {
		_ = os.RemoveAll(copyDir)
		return manifest, fmt.Errorf("ambil root salinan: %w", err)
	}
	if copyHead.TreeSize != liveHead.TreeSize || !strings.EqualFold(hex.EncodeToString(copyRoot), hex.EncodeToString(liveRoot)) {
		_ = os.RemoveAll(copyDir)
		return manifest, fmt.Errorf("salinan tidak konsisten: ukuran %d/%d, root %s/%s",
			copyHead.TreeSize, liveHead.TreeSize, hex.EncodeToString(copyRoot), hex.EncodeToString(liveRoot))
	}

	archive := filepath.Join(s.dir, fmt.Sprintf("%s%s%s", snapshotPrefix, stamp.Format("20060102T150405Z"), snapshotSuffix))
	archivedBytes, err := archiveDirectory(copyDir, archive)
	_ = os.RemoveAll(copyDir)
	if err != nil {
		_ = os.Remove(archive)
		return manifest, fmt.Errorf("bungkus arsip: %w", err)
	}

	manifest = snapshotManifest{
		File:      filepath.Base(archive),
		CreatedAt: stamp.Format(time.RFC3339),
		TreeSize:  liveHead.TreeSize,
		Root:      hex.EncodeToString(liveRoot),
		Bytes:     archivedBytes,
	}
	if auditorHead != nil {
		manifest.AuditorName = auditorName
		manifest.AuditorTreeSize = auditorHead.TreeSize
		manifest.AuditorTimestamp = auditorHead.Timestamp
	}
	if err := writeManifest(filepath.Join(s.dir, manifestName), manifest); err != nil {
		return manifest, fmt.Errorf("tulis manifest: %w", err)
	}

	s.pruneSnapshots()
	s.logf("snapshot tersimpan %s (treeSize=%d, %d byte)", manifest.File, manifest.TreeSize, manifest.Bytes)
	return manifest, nil
}

func (s *snapshotter) run(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		s.logf("snapshot nonaktif (interval %s)", interval)
		return
	}
	s.logf("snapshot KT aktif: setiap %s ke %s (simpan %d arsip terakhir)", interval, s.dir, s.keep)

	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if _, err := s.runOnce(ctx); err != nil {
				queryMetrics.snapshotFailed()
				s.logf("snapshot gagal: %v", err)
			} else {
				queryMetrics.snapshotStored(s.nowFn())
			}
			timer.Reset(interval)
		}
	}
}

func (s *snapshotter) pruneSnapshots() {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return
	}
	archives := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(name, snapshotPrefix) || !strings.HasSuffix(name, snapshotSuffix) {
			continue
		}
		archives = append(archives, name)
	}
	if len(archives) <= s.keep {
		return
	}
	sort.Sort(sort.Reverse(sort.StringSlice(archives)))
	for _, name := range archives[s.keep:] {
		if err := os.Remove(filepath.Join(s.dir, name)); err != nil {
			s.logf("gagal menghapus arsip lama %s: %v", name, err)
			continue
		}
		s.logf("arsip lama dihapus: %s", name)
	}
}

func writeManifest(path string, manifest snapshotManifest) error {
	payload, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func copyDirectory(src, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, relative)
		if info.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		return copyFile(path, target)
	})
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func archiveDirectory(src, archive string) (int64, error) {
	out, err := os.OpenFile(archive, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	gz := gzip.NewWriter(out)
	tw := tar.NewWriter(gz)

	walkErr := filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if relative == "." {
			return nil
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = filepath.ToSlash(relative)
		if info.IsDir() {
			header.Name += "/"
		}
		if err := tw.WriteHeader(header); err != nil {
			return err
		}
		if info.IsDir() || !info.Mode().IsRegular() {
			return nil
		}
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()
		_, err = io.Copy(tw, file)
		return err
	})

	if walkErr == nil {
		walkErr = tw.Close()
	} else {
		_ = tw.Close()
	}
	if err := gz.Close(); err != nil && walkErr == nil {
		walkErr = err
	}
	if err := out.Sync(); err != nil && walkErr == nil {
		walkErr = err
	}
	if err := out.Close(); err != nil && walkErr == nil {
		walkErr = err
	}
	if walkErr != nil {
		return 0, walkErr
	}
	info, err := os.Stat(archive)
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}
