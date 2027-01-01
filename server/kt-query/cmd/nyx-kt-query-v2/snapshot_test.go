// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"bytes"
	"crypto/mldsa"
	"strings"
	"testing"

	"github.com/signalapp/keytransparency/db"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"

	"github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
)

func TestVerifyCheckExpectations(t *testing.T) {
	root := strings.Repeat("ab", 32)

	cases := []struct {
		name     string
		size     uint64
		rootHex  string
		wantSize uint64
		wantRoot string
		wantErr  bool
	}{
		{name: "valid match, root case-insensitive", size: 5, rootHex: root, wantSize: 5, wantRoot: strings.ToUpper(root)},
		{name: "no expectations = no-op", size: 5, rootHex: root},
		{name: "different size", size: 6, rootHex: root, wantSize: 5, wantErr: true},
		{name: "different root", size: 5, rootHex: root, wantRoot: strings.Repeat("0", 64), wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := verifyCheckExpectations(tc.size, tc.rootHex, tc.wantSize, tc.wantRoot)
			if tc.wantErr && err == nil {
				t.Fatal("must fail, but passed")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("must not fail: %v", err)
			}
		})
	}
}

func TestNewestAuditorHeadMasukKeManifes(t *testing.T) {
	sigKey, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), bytes.Repeat([]byte{0x01}, mldsa.PrivateKeySize))
	if err != nil {
		t.Fatalf("log key: %v", err)
	}
	auditorKey, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), bytes.Repeat([]byte{0x31}, mldsa.PrivateKeySize))
	if err != nil {
		t.Fatalf("auditor key: %v", err)
	}
	cfg := &transparency.PrivateConfig{
		Mode:         transparency.ThirdPartyAuditing,
		SigKey:       sigKey,
		AuditorKeys:  map[string]*mldsa.PublicKey{"aud-drill": auditorKey.PublicKey()},
		PrefixAesKey: bytes.Repeat([]byte{0x03}, 32),
		OpeningKey:   bytes.Repeat([]byte{0x04}, 32),
	}
	tree, err := transparency.NewTree(cfg, db.NewMemoryTransparencyStore())
	if err != nil {
		t.Fatalf("build tree: %v", err)
	}

	if name, head := newestAuditorHead(tree); name != "" || head != nil {
		t.Fatalf("auditor head already present even though it is unsigned: %q %v", name, head)
	}

	if _, err := tree.UpdateSimple(&tpb.UpdateRequest{
		SearchKey:            append([]byte{PrefixSearchKeyUsernameHash}, bytes.Repeat([]byte{0x5a}, 32)...),
		Value:                nyxValueV2(1, 0x11),
		Consistency:          &tpb.Consistency{},
		ReturnUpdateResponse: true,
	}); err != nil {
		t.Fatalf("write entry: %v", err)
	}
	logHead := tree.GetTransparencyTreeHead()
	root, err := tree.GetLogTree().GetRoot(logHead.TreeSize)
	if err != nil {
		t.Fatalf("get root: %v", err)
	}
	auditorHead, _, err := transparency.SignNewAuditorHead(auditorKey, cfg.Public(), logHead.TreeSize, root, "aud-drill")
	if err != nil {
		t.Fatalf("tanda tangani head auditor: %v", err)
	}
	if err := tree.SetAuditorHead(&tpb.AuditorTreeHead{
		TreeSize:  auditorHead.TreeSize,
		Timestamp: auditorHead.Timestamp,
		Signature: auditorHead.Signature,
	}, "aud-drill"); err != nil {
		t.Fatalf("install auditor head: %v", err)
	}

	name, head := newestAuditorHead(tree)
	if name != "aud-drill" {
		t.Errorf("auditor name = %q, want aud-drill", name)
	}
	if head == nil || head.TreeSize != logHead.TreeSize || head.Timestamp != auditorHead.Timestamp {
		t.Fatalf("auditor head mismatch: %+v (want treeSize=%d timestamp=%d)",
			head, logHead.TreeSize, auditorHead.Timestamp)
	}
}
