// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"crypto/mldsa"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/signalapp/keytransparency/cmd/kt-server/pb"

	"google.golang.org/grpc"
)

func sortedKeys(keys map[string]*mldsa.PublicKey) []string {
	names := make([]string, 0, len(keys))
	for name := range keys {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func envInt(name string, fallback int) int {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil || parsed <= 0 {
		log.Printf("[kt-query-v2] %s invalid (%q), using %d", name, raw, fallback)
		return fallback
	}
	return parsed
}

func envDuration(name string, fallback time.Duration) time.Duration {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(raw)
	if err != nil {
		log.Printf("[kt-query-v2] %s invalid (%q), using %s", name, raw, fallback)
		return fallback
	}
	return parsed
}

func verifyCheckExpectations(treeSize uint64, rootHex string, wantSize uint64, wantRoot string) error {
	if wantSize != 0 && treeSize != wantSize {
		return fmt.Errorf("extracted tree size %d, manifest %d", treeSize, wantSize)
	}
	if wantRoot != "" && !strings.EqualFold(rootHex, wantRoot) {
		return fmt.Errorf("extracted root %s, manifest %s", rootHex, wantRoot)
	}
	return nil
}

func main() {
	configPath := flag.String("config", envOr("KT_V2_CONFIG_FILE", "kt-v2-config.yaml"),
		"kt-server YAML config path (shared with the NYX log writer)")
	readAddr := flag.String("read-addr", envOr("NYX_KT_V2_QUERY_ADDR", "127.0.0.1:8089"),
		"read HTTP address (must be loopback; the proxy runs in the NYX server)")
	writeAddr := flag.String("write-addr", envOr("NYX_KT_V2_WRITE_ADDR", "127.0.0.1:8088"),
		"test-update gRPC address; defaults to the writer's KT_V2_SERVER_URL")
	auditorAddr := flag.String("auditor-addr", envOr("NYX_KT_V2_AUDITOR_ADDR", "127.0.0.1:8087"),
		"third-party auditor service gRPC address (TreeSize/Audit/SetAuditorHead); empty = disabled")
	dbFile := flag.String("db", "", "override `db.file` from config")
	distinguished := flag.Duration("distinguished", 0,
		"distinguished key interval; 0 = use `api.distinguished` from the config")
	snapshotDir := flag.String("snapshot-dir", envOr("NYX_KT_V2_SNAPSHOT_DIR", ""),
		"database snapshot archive directory; empty = snapshots disabled")
	snapshotInterval := flag.Duration("snapshot-interval", envDuration("NYX_KT_V2_SNAPSHOT_INTERVAL", 24*time.Hour),
		"delay between snapshots (used when -snapshot-dir is set)")
	snapshotKeep := flag.Int("snapshot-keep", envInt("NYX_KT_V2_SNAPSHOT_KEEP", defaultSnapshotKeep),
		"number of recent snapshot archives kept in -snapshot-dir")
	metricsAddr := flag.String("metrics-addr", envOr("NYX_KT_V2_METRICS_ADDR", "127.0.0.1:9468"),
		"exporter address /metrics (loopback REQUIRED; \"0\" = off)")
	checkOnly := flag.Bool("check", false, "open the database + build the tree, then exit (deploy health check)")
	checkExpectSize := flag.Uint64("expect-size", 0, "with -check: fail if the extracted tree size differs")
	checkExpectRoot := flag.String("expect-root", "", "with -check: fail if the extracted root (hex) differs")
	flag.Parse()

	config, fileConfig, err := loadConfig(*configPath)
	if err != nil {
		log.Fatalf("[kt-query-v2] %v", err)
	}

	file := *dbFile
	if file == "" {
		file = fileConfig.DB.File
	}
	if file == "" {
		log.Fatal("[kt-query-v2] `db.file` is empty and -db was not given")
	}

	interval := *distinguished
	if interval == 0 {
		interval = fileConfig.API.Distinguished
	}

	store, err := openStore(file)
	if err != nil {
		log.Fatalf("[kt-query-v2] %v", err)
	}

	source := &storeTreeSource{cfg: config, store: store}
	tree, err := source.Tree()
	if err != nil {
		log.Fatalf("[kt-query-v2] %v", err)
	}
	head := tree.GetTransparencyTreeHead()
	log.Printf("[kt-query-v2] config=%s db=%s mode=%d treeSize=%d distinguished=%s",
		*configPath, file, config.Mode, head.TreeSize, interval)

	if *checkOnly {
		if *checkExpectSize == 0 && *checkExpectRoot == "" {
			return
		}
		root, err := tree.GetLogTree().GetRoot(head.TreeSize)
		if err != nil {
			log.Fatalf("[kt-query-v2] -check: get root: %v", err)
		}
		rootHex := hex.EncodeToString(root)
		if err := verifyCheckExpectations(head.TreeSize, rootHex, *checkExpectSize, *checkExpectRoot); err != nil {
			log.Fatalf("[kt-query-v2] -check FAILED: %v", err)
		}
		log.Printf("[kt-query-v2] -check cocok: treeSize=%d root=%s", head.TreeSize, rootHex)
		return
	} else if *checkExpectSize != 0 || *checkExpectRoot != "" {
		log.Fatalf("[kt-query-v2] -expect-size/-expect-root only apply together with -check")
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	mu := &sync.Mutex{}
	updates := &updateService{cfg: config, store: store, mu: mu}
	go updates.runDistinguished(ctx, interval)

	if _, err := startQueryMetrics(ctx, *metricsAddr, queryMetrics, log.Printf); err != nil {
		log.Printf("[kt-query-v2] metrics NOT active: %v", err)
	}

	queryMetrics.setTreeSize(head.TreeSize)
	if timestamp, ok := updates.distinguishedTimestamp(); ok {
		queryMetrics.setDistinguishedTimestamp(timestamp)
	}

	if *snapshotDir != "" {
		snapshotter := newSnapshotter(config, store, file, mu, *snapshotDir, *snapshotKeep)
		go snapshotter.run(ctx, *snapshotInterval)
	} else {
		log.Printf("[kt-query-v2] snapshot disabled (NYX_KT_V2_SNAPSHOT_DIR is empty)")
	}

	grpcListener, err := net.Listen("tcp", *writeAddr)
	if err != nil {
		log.Fatalf("[kt-query-v2] listen gRPC %s: %v", *writeAddr, err)
	}
	grpcServer := grpc.NewServer()
	pb.RegisterKeyTransparencyTestServiceServer(grpcServer, updates)
	go func() {
		log.Printf("[kt-query-v2] test-update gRPC on %s (for the NYX writer)", *writeAddr)
		if err := grpcServer.Serve(grpcListener); err != nil {
			log.Printf("[kt-query-v2] gRPC stopped: %v", err)
		}
	}()

	var auditorServer *grpc.Server
	var auditorListener net.Listener
	if *auditorAddr != "" {
		auditorListener, err = net.Listen("tcp", *auditorAddr)
		if err != nil {
			log.Fatalf("[kt-query-v2] listen gRPC auditor %s: %v", *auditorAddr, err)
		}
		auditorServer = grpc.NewServer()
		pb.RegisterKeyTransparencyAuditorServiceServer(auditorServer, &auditorService{cfg: config, store: store, mu: mu})
		auditors := "(no auditors configured)"
		if len(config.AuditorKeys) > 0 {
			auditors = strings.Join(sortedKeys(config.AuditorKeys), ",")
		}
		go func() {
			log.Printf("[kt-query-v2] auditor gRPC di %s — auditor terkonfigurasi: %s (mode=%d)",
				*auditorAddr, auditors, config.Mode)
			if err := auditorServer.Serve(auditorListener); err != nil {
				log.Printf("[kt-query-v2] auditor gRPC stopped: %v", err)
			}
		}()
	}

	httpServer := &http.Server{
		Addr:              *readAddr,
		Handler:           (&queryServer{source: source}).routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
	}

	go func() {
		<-ctx.Done()
		log.Printf("[kt-query-v2] stop signal received")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
		grpcServer.GracefulStop()
		if auditorServer != nil {
			auditorServer.GracefulStop()
		}
	}()

	log.Printf("[kt-query-v2] read HTTP on http://%s (loopback only — do not expose)", *readAddr)
	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[kt-query-v2] server stopped: %v", err)
	}
}
