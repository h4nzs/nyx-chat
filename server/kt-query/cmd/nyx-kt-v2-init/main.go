// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"crypto/mldsa"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	defaultConfigDir = "/etc/nyx/kt-v2"
	defaultDBFile    = "/var/lib/nyx/kt-v2/tree.db"
	defaultAuditor   = "nyx-primary-auditor-v2"
)

type options struct {
	configDir   string
	dbFile      string
	auditorName string
	auditorKey  string
	force       bool
}

func main() {
	opts := options{}
	flag.StringVar(&opts.configDir, "config-dir", defaultConfigDir, "config + key directory (root-only)")
	flag.StringVar(&opts.dbFile, "db", defaultDBFile, "v2 LevelDB location")
	flag.StringVar(&opts.auditorName, "auditor-name", defaultAuditor, "auditor name in `api.auditors`")
	flag.StringVar(&opts.auditorKey, "auditor-key", "", "auditor seed file (default <config-dir>/auditor.key)")
	flag.BoolVar(&opts.force, "force", false, "rewrite existing config/keys (ERASES the old log identity)")
	flag.Parse()

	paths, err := initialize(opts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[kt-v2-init] %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("[kt-v2-init] config  : %s\n", paths.config)
	fmt.Printf("[kt-v2-init] database: %s\n", paths.db)
	fmt.Printf("[kt-v2-init] auditor : %s (key %s)\n", paths.auditorName, paths.auditorKey)
	fmt.Printf("[kt-v2-init] mode    : ThirdPartyAuditing (ML-DSA-65)\n")
}

type paths struct {
	config      string
	db          string
	auditorKey  string
	auditorName string
}

func initialize(opts options) (paths, error) {
	if strings.TrimSpace(opts.configDir) == "" {
		return paths{}, errors.New("config-dir is empty")
	}
	if strings.TrimSpace(opts.dbFile) == "" {
		return paths{}, errors.New("db is empty")
	}
	if strings.TrimSpace(opts.auditorName) == "" {
		return paths{}, errors.New("auditor-name is empty")
	}

	auditorKey := opts.auditorKey
	if auditorKey == "" {
		auditorKey = filepath.Join(opts.configDir, "auditor.key")
	}
	configPath := filepath.Join(opts.configDir, "config.yaml")
	out := paths{config: configPath, db: opts.dbFile, auditorKey: auditorKey, auditorName: opts.auditorName}

	_, configErr := os.Stat(configPath)
	if configErr == nil && !opts.force {
		return out, fmt.Errorf("%s already exists — use -force only if you really want to replace the log identity", configPath)
	}
	if configErr != nil && !errors.Is(configErr, os.ErrNotExist) {
		return out, fmt.Errorf("check %s: %w", configPath, configErr)
	}

	for _, dir := range []string{opts.configDir, filepath.Dir(opts.dbFile)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return out, fmt.Errorf("create directory %s: %w", dir, err)
		}
	}

	signingSeed, err := randomSeed()
	if err != nil {
		return out, err
	}
	prefixKey, err := randomSeed()
	if err != nil {
		return out, err
	}
	openingKey, err := randomSeed()
	if err != nil {
		return out, err
	}
	auditorSeed, err := randomSeed()
	if err != nil {
		return out, err
	}
	auditorPrivate, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), auditorSeed)
	if err != nil {
		return out, fmt.Errorf("ML-DSA auditor key: %w", err)
	}
	auditorPublic := auditorPrivate.PublicKey().Bytes()

	config := fmt.Sprintf(`# NYX Key Transparency v2 — written by nyx-kt-v2-init.
# Do not edit by hand except to change keys with the documented procedure
# (docs/35 §35.7): changing the signing-key makes every old proof unverifiable.
api:
  signing-key: %q
  prefix-key: %q
  opening-key: %q
  auditors:
    %q: %q
  distinguished: 1m
db:
  file: %q
`,
		hex.EncodeToString(signingSeed),
		hex.EncodeToString(prefixKey),
		hex.EncodeToString(openingKey),
		opts.auditorName,
		hex.EncodeToString(auditorPublic),
		opts.dbFile,
	)

	if err := writeFileAtomic(auditorKey, []byte(hex.EncodeToString(auditorSeed)+"\n")); err != nil {
		return out, err
	}
	if err := writeFileAtomic(configPath, []byte(config)); err != nil {
		return out, err
	}
	return out, nil
}

func randomSeed() ([]byte, error) {
	seed := make([]byte, mldsa.PrivateKeySize)
	if _, err := rand.Read(seed); err != nil {
		return nil, fmt.Errorf("read entropy: %w", err)
	}
	return seed, nil
}

func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	temp, err := os.CreateTemp(dir, ".nyx-kt-v2-*")
	if err != nil {
		return fmt.Errorf("create temporary file in %s: %w", dir, err)
	}
	tempName := temp.Name()
	defer os.Remove(tempName)
	if err := temp.Chmod(0o600); err != nil {
		temp.Close()
		return fmt.Errorf("set mode %s: %w", tempName, err)
	}
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return fmt.Errorf("write %s: %w", tempName, err)
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return fmt.Errorf("sync %s: %w", tempName, err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close %s: %w", tempName, err)
	}
	if err := os.Rename(tempName, path); err != nil {
		return fmt.Errorf("install %s: %w", path, err)
	}
	return nil
}
