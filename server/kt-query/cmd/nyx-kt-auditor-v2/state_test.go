// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"crypto/mldsa"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func newTestStateStore(t *testing.T) (*fileStateStore, string, *mldsa.PrivateKey) {
	t.Helper()
	privateKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create key: %v", err)
	}
	path := filepath.Join(t.TempDir(), "state.json")
	return newFileStateStore(path, privateKey), path, privateKey
}

func sampleState() *auditorState {
	return &auditorState{
		totalUpdatesProcessed: 3,
		prefixTreeRootHash:    randomBytes(32),
		logTreeNodes: []logTreeNode{
			{id: 1, hash: randomBytes(32)},
			{id: 4, hash: randomBytes(32)},
		},
	}
}

func TestStateStorePutaranPenuh(t *testing.T) {
	store, path, _ := newTestStateStore(t)
	before, err := store.load()
	if err != nil {
		t.Fatalf("load empty state: %v", err)
	}
	if before != nil {
		t.Fatalf("empty state returns %+v, want nil", before)
	}

	original := sampleState()
	if err := store.store(original); err != nil {
		t.Fatalf("store: %v", err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if permission := info.Mode().Perm(); permission != 0o600 {
		t.Fatalf("state mode = %04o, want 0600", permission)
	}

	loaded, err := store.load()
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if loaded == nil {
		t.Fatal("stored state could not be read")
	}
	if loaded.totalUpdatesProcessed != original.totalUpdatesProcessed {
		t.Fatalf("totalUpdatesProcessed = %d, want %d", loaded.totalUpdatesProcessed, original.totalUpdatesProcessed)
	}
	if string(loaded.prefixTreeRootHash) != string(original.prefixTreeRootHash) {
		t.Fatal("prefix tree root differs after a full round")
	}
	if len(loaded.logTreeNodes) != len(original.logTreeNodes) {
		t.Fatalf("node count = %d, want %d", len(loaded.logTreeNodes), len(original.logTreeNodes))
	}
	for index := range original.logTreeNodes {
		if loaded.logTreeNodes[index].id != original.logTreeNodes[index].id ||
			string(loaded.logTreeNodes[index].hash) != string(original.logTreeNodes[index].hash) {
			t.Fatalf("node %d differs after a full round", index)
		}
	}
}

func TestStateStoreMenolakStateYangDiubah(t *testing.T) {
	store, path, _ := newTestStateStore(t)
	if err := store.store(sampleState()); err != nil {
		t.Fatalf("store: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var file stateFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("urai: %v", err)
	}
	file.TotalUpdatesProcessed = 100
	tampered, err := json.Marshal(file)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.WriteFile(path, tampered, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}

	if _, err := store.load(); err == nil {
		t.Fatal("a modified state was accepted — it must be rejected because the signature does not match")
	}
}

func TestStateStoreMenolakStateDariKunciLain(t *testing.T) {
	store, path, _ := newTestStateStore(t)
	if err := store.store(sampleState()); err != nil {
		t.Fatalf("store: %v", err)
	}

	otherKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create other key: %v", err)
	}
	other := newFileStateStore(path, otherKey)
	if _, err := other.load(); err == nil {
		t.Fatal("another auditor's state accepted — should be rejected")
	}
}

func TestStateStoreMenolakIsiTidakLengkap(t *testing.T) {
	store, path, privateKey := newTestStateStore(t)

	write := func(payload statePayload) {
		signed, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		signature, err := signState(privateKey, signed)
		if err != nil {
			t.Fatalf("tandatangani: %v", err)
		}
		raw, err := json.Marshal(stateFile{
			statePayload: payload,
			Signature:    base64.StdEncoding.EncodeToString(signature),
		})
		if err != nil {
			t.Fatalf("marshal file: %v", err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
	}

	write(statePayload{TotalUpdatesProcessed: 0, PrefixTreeRootHash: ""})
	if _, err := store.load(); err == nil {
		t.Fatal("state with zero updates accepted")
	}

	write(statePayload{TotalUpdatesProcessed: 1, PrefixTreeRootHash: "zz"})
	if _, err := store.load(); err == nil {
		t.Fatal("non-hex prefix tree root accepted")
	}
	write(statePayload{TotalUpdatesProcessed: 1, PrefixTreeRootHash: "aabb"})
	if _, err := store.load(); err == nil {
		t.Fatal("2-byte prefix tree root accepted")
	}
}
