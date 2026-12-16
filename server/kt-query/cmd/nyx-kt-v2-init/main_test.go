// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"crypto/mldsa"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v2"
)

type generatedConfig struct {
	API struct {
		SigningKey    string            `yaml:"signing-key"`
		PrefixKey     string            `yaml:"prefix-key"`
		OpeningKey    string            `yaml:"opening-key"`
		Auditors      map[string]string `yaml:"auditors"`
		Distinguished time.Duration     `yaml:"distinguished"`
	} `yaml:"api"`
	DB struct {
		File string `yaml:"file"`
	} `yaml:"db"`
}

func TestInitializeMembuatConfigDanKunci(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "data", "tree.db")
	opts := options{
		configDir:   filepath.Join(dir, "etc"),
		dbFile:      db,
		auditorName: "auditor-uji",
	}

	got, err := initialize(opts)
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if got.config != filepath.Join(opts.configDir, "config.yaml") {
		t.Fatalf("config path = %s", got.config)
	}

	raw, err := os.ReadFile(got.config)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	var parsed generatedConfig
	if err := yaml.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("urai config: %v", err)
	}
	if parsed.DB.File != db {
		t.Fatalf("db.file = %q", parsed.DB.File)
	}
	if parsed.API.Distinguished != time.Minute {
		t.Fatalf("api.distinguished = %s", parsed.API.Distinguished)
	}
	for name, value := range map[string]string{
		"signing-key": parsed.API.SigningKey,
		"prefix-key":  parsed.API.PrefixKey,
		"opening-key": parsed.API.OpeningKey,
	} {
		decoded, err := hex.DecodeString(value)
		if err != nil || len(decoded) != mldsa.PrivateKeySize {
			t.Fatalf("%s is not a 32-byte seed: %v (%d)", name, err, len(decoded))
		}
	}
	public, err := hex.DecodeString(parsed.API.Auditors["auditor-uji"])
	if err != nil {
		t.Fatalf("auditor key is not hex: %v", err)
	}
	if _, err := mldsa.NewPublicKey(mldsa.MLDSA65(), public); err != nil {
		t.Fatalf("auditor key invalid: %v", err)
	}

	info, err := os.Stat(got.auditorKey)
	if err != nil {
		t.Fatalf("stat auditor key: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("auditor key mode = %04o", info.Mode().Perm())
	}
	configInfo, err := os.Stat(got.config)
	if err != nil {
		t.Fatalf("stat config: %v", err)
	}
	if configInfo.Mode().Perm() != 0o600 {
		t.Fatalf("mode config = %04o", configInfo.Mode().Perm())
	}
	seed, err := os.ReadFile(got.auditorKey)
	if err != nil {
		t.Fatalf("read auditor key: %v", err)
	}
	if len(strings.TrimSpace(string(seed))) != mldsa.PrivateKeySize*2 {
		t.Fatalf("auditor seed is not 32 bytes of hex")
	}

	if _, err := initialize(opts); err == nil {
		t.Fatal("second initialize should reject the existing config")
	}
}

func TestInitializeForceMenggantiKunci(t *testing.T) {
	dir := t.TempDir()
	opts := options{
		configDir:   filepath.Join(dir, "etc"),
		dbFile:      filepath.Join(dir, "tree.db"),
		auditorName: "auditor-uji",
	}
	if _, err := initialize(opts); err != nil {
		t.Fatalf("first initialize: %v", err)
	}
	first, err := os.ReadFile(filepath.Join(opts.configDir, "config.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	opts.force = true
	if _, err := initialize(opts); err != nil {
		t.Fatalf("initialize force: %v", err)
	}
	second, err := os.ReadFile(filepath.Join(opts.configDir, "config.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if string(first) == string(second) {
		t.Fatal("config did not change after -force")
	}
}
