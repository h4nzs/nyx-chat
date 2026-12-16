// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"crypto/mldsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/signalapp/keytransparency/cmd/kt-server/pb"

	transparency "github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
)

const auditorNameMetadataKey = "x-nyx-auditor-name"

const httpTimeout = 15 * time.Second

type options struct {
	name              string
	keyFile           string
	stateFile         string
	readURL           string
	auditorAddr       string
	metricsAddr       string
	batchSize         uint64
	interval          time.Duration
	signatureInterval time.Duration
	signaturePageSize uint64
	once              bool
	check             bool
	printPublicKey    bool
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	log.SetPrefix("[kt-auditor-v2] ")

	parsed, err := parseFlags(os.Args[1:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "❌ %v\n", err)
		os.Exit(2)
	}
	if err := run(parsed); err != nil {
		fmt.Fprintf(os.Stderr, "❌ %v\n", err)
		os.Exit(1)
	}
}

func parseFlags(args []string) (options, error) {
	var parsed options
	flags := flag.NewFlagSet("nyx-kt-auditor", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	flags.StringVar(&parsed.name, "name", envOr("NYX_KT_V2_AUDITOR_NAME", ""),
		"auditor name; must have an entry in the log config `api.auditors`")
	flags.StringVar(&parsed.keyFile, "key-file", envOr("NYX_KT_V2_AUDITOR_KEY_FILE", ""),
		"file with the auditor ML-DSA-65 seed (64 hex characters = 32 bytes, mode 0600)")
	flags.StringVar(&parsed.stateFile, "state-file", envOr("NYX_KT_V2_AUDITOR_STATE_FILE", "/var/lib/nyx/kt-auditor-v2/state.json"),
		"auditor state file (signed JSON; created if absent)")
	flags.StringVar(&parsed.readURL, "read-url", envOr("NYX_KT_V2_QUERY_URL", "http://127.0.0.1:8089"),
		"read service base URL (used to fetch /config)")
	flags.StringVar(&parsed.auditorAddr, "auditor-addr", envOr("NYX_KT_V2_AUDITOR_ADDR", "127.0.0.1:8087"),
		"log auditor service gRPC address")
	flags.StringVar(&parsed.metricsAddr, "metrics-addr", envOr("NYX_KT_V2_AUDITOR_METRICS_ADDR", "127.0.0.1:9469"),
		"exporter address /metrics (loopback REQUIRED; \"0\" = off)")
	flags.Uint64Var(&parsed.batchSize, "batch-size", envUint("NYX_KT_V2_AUDITOR_BATCH_SIZE", auditMaxBatchSize),
		"number of updates per Audit request (max 1000, upstream limit)")
	flags.DurationVar(&parsed.interval, "interval", envDuration("NYX_KT_V2_AUDITOR_INTERVAL", time.Minute),
		"delay between audit rounds")
	flags.DurationVar(&parsed.signatureInterval, "signature-interval", envDuration("NYX_KT_V2_AUDITOR_SIGNATURE_INTERVAL", time.Hour),
		"cadence for sending the signed tree head (0 = every round)")
	flags.Uint64Var(&parsed.signaturePageSize, "signature-page-size", envUint("NYX_KT_V2_AUDITOR_SIGNATURE_PAGE_SIZE", 1_000_000),
		"number of updates that trigger sending a tree head")
	flags.BoolVar(&parsed.once, "once", false,
		"process every available update, send ONE tree head at the end, then exit (drill/verification)")
	flags.BoolVar(&parsed.check, "check", false,
		"check service config + auditor service connection, then exit (does not touch state)")
	flags.BoolVar(&parsed.printPublicKey, "print-public-key", false,
		"print the auditor public key (hex) + a ready-to-paste `api.auditors` line, then exit")
	flags.Usage = func() {
		fmt.Fprint(os.Stderr, `nyx-kt-auditor-v2 — third-party auditor (ML-DSA-65) for the NYX KT v2 log

  nyx-kt-auditor-v2 -name <name> -key-file <file> [-state-file <file>]
                    [-read-url http://127.0.0.1:8089] [-auditor-addr 127.0.0.1:8087]
                    [-metrics-addr 127.0.0.1:9469]
                    [-batch-size 1000] [-interval 1m] [-signature-interval 1h]
                    [-signature-page-size 1000000] [-once] [-check] [-print-public-key]

Every flag can also come from env: NYX_KT_V2_AUDITOR_NAME, NYX_KT_V2_AUDITOR_KEY_FILE,
NYX_KT_V2_AUDITOR_STATE_FILE, NYX_KT_V2_QUERY_URL, NYX_KT_V2_AUDITOR_ADDR,
NYX_KT_V2_AUDITOR_METRICS_ADDR, dst.

Exits with status ≠ 0 if the service config is not mode 3, the auditor key is
not registered in the config, or an update cannot be verified.
`)
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		return parsed, err
	}
	if parsed.name == "" {
		return parsed, errors.New("flag -name is required (auditor name in `api.auditors`)")
	}
	if parsed.keyFile == "" {
		return parsed, errors.New("flag -key-file is required (auditor ML-DSA-65 seed)")
	}
	if parsed.stateFile == "" && !parsed.check {
		return parsed, errors.New("flag -state-file is required")
	}
	return parsed, nil
}

func run(parsed options) error {
	privateKey, err := loadAuditorKey(parsed.keyFile)
	if err != nil {
		return err
	}
	publicKey := privateKey.PublicKey()

	if parsed.printPublicKey {
		fmt.Printf("%x\n", publicKey.Bytes())
		fmt.Printf("api.auditors:\n  %s: %x\n", parsed.name, publicKey.Bytes())
		return nil
	}

	config, err := fetchPublicConfig(parsed.readURL, parsed.name, publicKey)
	if err != nil {
		return err
	}
	log.Printf("config=%s mode=%d auditor key %q matches the registered one",
		parsed.readURL, config.Mode, parsed.name)

	conn, err := dialAuditor(parsed.auditorAddr, parsed.name)
	if err != nil {
		return err
	}
	defer conn.Close()
	client := pb.NewKeyTransparencyAuditorServiceClient(conn)

	if parsed.check {
		ctx, cancel := context.WithTimeout(context.Background(), httpTimeout)
		defer cancel()
		response, err := client.TreeSize(ctx, &emptypb.Empty{})
		if err != nil {
			return fmt.Errorf("TreeSize: %w", err)
		}
		fmt.Printf("OK kt-auditor mode=3 auditor=%s treeSize=%d\n", parsed.name, response.GetTreeSize())
		return nil
	}

	store := newFileStateStore(parsed.stateFile, privateKey)
	runner, err := newAuditorRunner(
		parsed.name, privateKey, config, client, store,
		parsed.batchSize, parsed.interval, parsed.signatureInterval, parsed.signaturePageSize,
		time.Now, log.Printf,
	)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if parsed.once {
		if err := runner.loadState(); err != nil {
			return err
		}
		processed, err := runner.runOnceForceHead(ctx)
		if err != nil {
			return err
		}
		fmt.Printf("OK kt-auditor once updates=%d treeSize=%d state=%s\n",
			processed, runner.totalUpdatesProcessed, parsed.stateFile)
		return nil
	}

	if _, err := startAuditorMetrics(ctx, parsed.metricsAddr, runner.metrics, log.Printf); err != nil {
		return err
	}

	return runner.run(ctx)
}

func loadAuditorKey(path string) (*mldsa.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read auditor key %s: %w", path, err)
	}
	if info, err := os.Stat(path); err == nil && info.Mode().Perm()&0o077 != 0 {
		log.Printf("warning: %s has mode %04o — should be 0600", path, info.Mode().Perm())
	}

	trimmed := strings.TrimPrefix(strings.TrimSpace(string(raw)), "0x")
	seed, err := hex.DecodeString(trimmed)
	if err != nil {
		return nil, fmt.Errorf("auditor key %s is not hex: %w", path, err)
	}
	if len(seed) != mldsa.PrivateKeySize {
		return nil, fmt.Errorf("auditor key %s is %d bytes, want %d (ML-DSA-65 seed)", path, len(seed), mldsa.PrivateKeySize)
	}
	key, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), seed)
	if err != nil {
		return nil, fmt.Errorf("auditor key %s is invalid: %w", path, err)
	}
	return key, nil
}

type configPayload struct {
	Mode            int      `json:"mode"`
	SignatureKey    string   `json:"signatureKey"`
	AuditorKeys     []string `json:"auditorKeys"`
	SearchKeyPrefix string   `json:"searchKeyPrefix"`
	ValueFormat     string   `json:"valueFormat"`
	ABIVersion      int      `json:"abiVersion"`
}

func fetchPublicConfig(base, name string, publicKey *mldsa.PublicKey) (*transparency.PublicConfig, error) {
	client := &http.Client{Timeout: httpTimeout}
	response, err := client.Get(strings.TrimRight(base, "/") + "/config")
	if err != nil {
		return nil, fmt.Errorf("GET /config: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 512))
		return nil, fmt.Errorf("GET /config: status %d: %s", response.StatusCode, strings.TrimSpace(string(body)))
	}

	var payload configPayload
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return nil, fmt.Errorf("GET /config: urai JSON: %w", err)
	}
	if payload.ABIVersion != 2 || payload.ValueFormat != "nyx-kt-value-v2" {
		return nil, fmt.Errorf("service is not a KT v2 log (abiVersion=%d valueFormat=%q) — "+
			"arahkan -read-url ke nyx-kt-query-v2", payload.ABIVersion, payload.ValueFormat)
	}
	if transparency.DeploymentMode(payload.Mode) != transparency.ThirdPartyAuditing {
		return nil, fmt.Errorf("service runs in mode %d, not 3 (ThirdPartyAuditing) — "+
			"add the auditor to `api.auditors` in the log config then restart the service", payload.Mode)
	}

	sigKey, err := parseMLDSAPublicKey(payload.SignatureKey)
	if err != nil {
		return nil, fmt.Errorf("signatureKey: %w", err)
	}

	auditors := make(map[string]*mldsa.PublicKey, len(payload.AuditorKeys))
	found := false
	for index, value := range payload.AuditorKeys {
		key, err := parseMLDSAPublicKey(value)
		if err != nil {
			return nil, fmt.Errorf("auditorKeys[%d]: %w", index, err)
		}
		if key.Equal(publicKey) {
			found = true
			auditors[name] = key
			continue
		}
		auditors[fmt.Sprintf("config-%d", index)] = key
	}
	if !found {
		return nil, fmt.Errorf("this auditor public key is not among the %d keys registered in the log config — "+
			"check the `api.auditors` entry for %q", len(payload.AuditorKeys), name)
	}

	return &transparency.PublicConfig{
		Mode:        transparency.ThirdPartyAuditing,
		SigKey:      sigKey,
		AuditorKeys: auditors,
	}, nil
}

func parseMLDSAPublicKey(value string) (*mldsa.PublicKey, error) {
	raw, err := hex.DecodeString(value)
	if err != nil {
		return nil, fmt.Errorf("not hex: %w", err)
	}
	if len(raw) != transparency.MLDSA65PublicKeySize {
		return nil, fmt.Errorf("%d bytes, want %d", len(raw), transparency.MLDSA65PublicKeySize)
	}
	key, err := mldsa.NewPublicKey(mldsa.MLDSA65(), raw)
	if err != nil {
		return nil, fmt.Errorf("invalid: %w", err)
	}
	return key, nil
}

func dialAuditor(addr, name string) (*grpc.ClientConn, error) {
	conn, err := grpc.NewClient(addr,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithUnaryInterceptor(func(ctx context.Context, method string, request, reply any, cc *grpc.ClientConn, invoker grpc.UnaryInvoker, opts ...grpc.CallOption) error {
			return invoker(metadata.AppendToOutgoingContext(ctx, auditorNameMetadataKey, name), method, request, reply, cc, opts...)
		}),
	)
	if err != nil {
		return nil, fmt.Errorf("connect auditor service %s: %w", addr, err)
	}
	return conn, nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func envUint(name string, fallback uint64) uint64 {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback
	}
	parsed, err := parseUint(raw)
	if err != nil {
		log.Printf("env %s invalid (%q), using %d", name, raw, fallback)
		return fallback
	}
	return parsed
}

func parseUint(raw string) (uint64, error) {
	var parsed uint64
	if _, err := fmt.Sscanf(strings.TrimSpace(raw), "%d", &parsed); err != nil {
		return 0, err
	}
	return parsed, nil
}

func envDuration(name string, fallback time.Duration) time.Duration {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(raw)
	if err != nil {
		log.Printf("env %s invalid (%q), using %s", name, raw, fallback)
		return fallback
	}
	return parsed
}
