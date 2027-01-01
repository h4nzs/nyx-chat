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
		t.Fatalf("parse config: %v", err)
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

func TestInitializeWithSecondAuditor(t *testing.T) {
	dir := t.TempDir()
	opts := options{
		configDir:         filepath.Join(dir, "etc"),
		dbFile:            filepath.Join(dir, "tree.db"),
		auditorName:       "auditor-1",
		secondAuditorName: "auditor-2",
	}
	got, err := initialize(opts)
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	raw, err := os.ReadFile(got.config)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	var parsed generatedConfig
	if err := yaml.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("parse config: %v", err)
	}
	if len(parsed.API.Auditors) != 2 {
		t.Fatalf("auditors = %d, want 2", len(parsed.API.Auditors))
	}
	if parsed.API.Auditors["auditor-1"] == parsed.API.Auditors["auditor-2"] {
		t.Fatal("both auditors got the same public key")
	}
	for name, key := range parsed.API.Auditors {
		public, err := hex.DecodeString(key)
		if err != nil {
			t.Fatalf("auditor %s key is not hex: %v", name, err)
		}
		if _, err := mldsa.NewPublicKey(mldsa.MLDSA65(), public); err != nil {
			t.Fatalf("auditor %s key invalid: %v", name, err)
		}
	}
	for _, keyPath := range []string{got.auditorKey, got.secondAuditorKey} {
		info, err := os.Stat(keyPath)
		if err != nil {
			t.Fatalf("stat %s: %v", keyPath, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %04o", keyPath, info.Mode().Perm())
		}
	}
}

func TestAddSecondAuditorToExistingConfigKeepsLogIdentity(t *testing.T) {
	dir := t.TempDir()
	opts := options{
		configDir:   filepath.Join(dir, "etc"),
		dbFile:      filepath.Join(dir, "tree.db"),
		auditorName: "auditor-1",
	}
	if _, err := initialize(opts); err != nil {
		t.Fatalf("initial initialize: %v", err)
	}
	first, err := os.ReadFile(filepath.Join(opts.configDir, "config.yaml"))
	if err != nil {
		t.Fatal(err)
	}

	upgrade := opts
	upgrade.secondAuditorName = "nyx-java-auditor-v2"
	upgrade.secondAuditorKey = filepath.Join(opts.configDir, "auditor-java.key")
	upgrade.addSecondAuditor = true
	got, err := initialize(upgrade)
	if err != nil {
		t.Fatalf("add second auditor: %v", err)
	}

	second, err := os.ReadFile(filepath.Join(opts.configDir, "config.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(second), "auditor-1") || !strings.Contains(string(second), "nyx-java-auditor-v2") {
		t.Fatalf("config lost/gained wrong auditors:\n%s", second)
	}
	var firstCfg, secondCfg generatedConfig
	if err := yaml.Unmarshal(first, &firstCfg); err != nil {
		t.Fatal(err)
	}
	if err := yaml.Unmarshal(second, &secondCfg); err != nil {
		t.Fatal(err)
	}
	if firstCfg.API.SigningKey != secondCfg.API.SigningKey {
		t.Fatal("adding an auditor changed the log signing key")
	}
	if firstCfg.API.Auditors["auditor-1"] != secondCfg.API.Auditors["auditor-1"] {
		t.Fatal("adding an auditor changed the existing auditor key")
	}
	if len(secondCfg.API.Auditors) != 2 || secondCfg.API.Auditors["nyx-java-auditor-v2"] == "" {
		t.Fatalf("second auditor missing: %+v", secondCfg.API.Auditors)
	}
	info, err := os.Stat(got.secondAuditorKey)
	if err != nil {
		t.Fatalf("stat second key: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("second key mode = %04o", info.Mode().Perm())
	}

	// Idempotent on the next stack start.
	before, _ := os.ReadFile(filepath.Join(opts.configDir, "config.yaml"))
	if _, err := initialize(upgrade); err != nil {
		t.Fatalf("second add: %v", err)
	}
	after, _ := os.ReadFile(filepath.Join(opts.configDir, "config.yaml"))
	if string(before) != string(after) {
		t.Fatal("adding the same auditor twice changed the config")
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
