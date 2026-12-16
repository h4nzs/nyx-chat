// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"crypto/mldsa"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	transparency "github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
)

func writeKeyFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "auditor.key")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}
	return path
}

func TestLoadAuditorKey(t *testing.T) {
	seed := make([]byte, mldsa.PrivateKeySize)
	for index := range seed {
		seed[index] = byte(index + 1)
	}
	expected, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), seed)
	if err != nil {
		t.Fatalf("create reference key: %v", err)
	}

	t.Run("hex with newline", func(t *testing.T) {
		path := writeKeyFile(t, hex.EncodeToString(seed)+"\n")
		key, err := loadAuditorKey(path)
		if err != nil {
			t.Fatalf("loadAuditorKey: %v", err)
		}
		if !key.Equal(expected) {
			t.Fatal("loaded key differs from the seed")
		}
	})

	t.Run("with 0x prefix", func(t *testing.T) {
		path := writeKeyFile(t, "0x"+hex.EncodeToString(seed))
		key, err := loadAuditorKey(path)
		if err != nil {
			t.Fatalf("loadAuditorKey: %v", err)
		}
		if !key.Equal(expected) {
			t.Fatal("key with the 0x prefix differs from the seed")
		}
	})

	t.Run("not hex", func(t *testing.T) {
		path := writeKeyFile(t, strings.Repeat("z", 64))
		if _, err := loadAuditorKey(path); err == nil {
			t.Fatal("non-hex key accepted")
		}
	})

	t.Run("wrong length", func(t *testing.T) {
		path := writeKeyFile(t, hex.EncodeToString(seed[:16]))
		if _, err := loadAuditorKey(path); err == nil {
			t.Fatal("16-byte seed accepted")
		}
	})

	t.Run("file missing", func(t *testing.T) {
		if _, err := loadAuditorKey(filepath.Join(t.TempDir(), "missing")); err == nil {
			t.Fatal("missing file accepted")
		}
	})
}

func TestFetchPublicConfigMenolakModeBukanTiga(t *testing.T) {
	privateKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create key: %v", err)
	}
	publicKey := privateKey.PublicKey()
	_, err = fetchPublicConfig("http://127.0.0.1:1/missing", testAuditorName, publicKey)
	if err == nil {
		t.Fatal("an unreachable address was accepted")
	}
}

func TestFetchPublicConfigV2(t *testing.T) {
	logKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create log key: %v", err)
	}
	auditorKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create auditor key: %v", err)
	}
	otherKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create other key: %v", err)
	}

	payload := func(abi int, auditorKeys []string) string {
		raw, err := json.Marshal(map[string]any{
			"mode":            3,
			"signatureKey":    hex.EncodeToString(logKey.PublicKey().Bytes()),
			"auditorKeys":     auditorKeys,
			"valueFormat":     "nyx-kt-value-v2",
			"abiVersion":      abi,
			"searchKeyPrefix": "00",
		})
		if err != nil {
			t.Fatalf("marshal config: %v", err)
		}
		return string(raw)
	}

	serve := func(body string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(body))
		}))
	}

	t.Run("config v2 sah", func(t *testing.T) {
		server := serve(payload(2, []string{
			hex.EncodeToString(otherKey.PublicKey().Bytes()),
			hex.EncodeToString(auditorKey.PublicKey().Bytes()),
		}))
		defer server.Close()
		config, err := fetchPublicConfig(server.URL, testAuditorName, auditorKey.PublicKey())
		if err != nil {
			t.Fatalf("fetchPublicConfig: %v", err)
		}
		if config.Mode != transparency.ThirdPartyAuditing {
			t.Fatalf("mode = %d", config.Mode)
		}
		if !config.SigKey.Equal(logKey.PublicKey()) {
			t.Fatal("log signing keys do not match")
		}
		if config.AuditorKeys[testAuditorName] == nil {
			t.Fatal("the auditor's own key is not registered under the auditor name")
		}
		if len(config.AuditorKeys) != 2 {
			t.Fatalf("registered auditors = %d, want 2", len(config.AuditorKeys))
		}
	})

	t.Run("rejects log v1", func(t *testing.T) {
		server := serve(payload(1, []string{hex.EncodeToString(auditorKey.PublicKey().Bytes())}))
		defer server.Close()
		if _, err := fetchPublicConfig(server.URL, testAuditorName, auditorKey.PublicKey()); err == nil {
			t.Fatal("config abiVersion 1 accepted")
		}
	})

	t.Run("rejects an unregistered auditor key", func(t *testing.T) {
		server := serve(payload(2, []string{hex.EncodeToString(otherKey.PublicKey().Bytes())}))
		defer server.Close()
		if _, err := fetchPublicConfig(server.URL, testAuditorName, auditorKey.PublicKey()); err == nil {
			t.Fatal("an unregistered auditor key was accepted")
		}
	})
}
