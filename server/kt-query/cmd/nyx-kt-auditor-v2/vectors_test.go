// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"bytes"
	"crypto/mldsa"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"

	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"

	transparency "github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
)

type vectorShouldFail struct {
	description string
	updates     []*tpb.AuditorUpdate
}

type vectorUpdateAndHash struct {
	update  *tpb.AuditorUpdate
	logRoot []byte
}

type testVectors struct {
	shouldFail    []vectorShouldFail
	shouldSucceed []vectorUpdateAndHash
}

type protoField struct {
	number   protowire.Number
	varint   uint64
	bytes    []byte
	isVarint bool
}

func walkFields(t *testing.T, raw []byte, visit func(field protoField)) {
	t.Helper()
	for len(raw) > 0 {
		number, typ, tagLength := protowire.ConsumeTag(raw)
		if tagLength < 0 {
			t.Fatalf("invalid protobuf tag: %v", protowire.ParseError(tagLength))
		}
		raw = raw[tagLength:]

		switch typ {
		case protowire.BytesType:
			value, length := protowire.ConsumeBytes(raw)
			if length < 0 {
				t.Fatalf("field %d truncated: %v", number, protowire.ParseError(length))
			}
			visit(protoField{number: number, bytes: value})
			raw = raw[length:]
		case protowire.VarintType:
			value, length := protowire.ConsumeVarint(raw)
			if length < 0 {
				t.Fatalf("varint field %d truncated: %v", number, protowire.ParseError(length))
			}
			visit(protoField{number: number, varint: value, isVarint: true})
			raw = raw[length:]
		default:
			length := protowire.ConsumeFieldValue(number, typ, raw)
			if length < 0 {
				t.Fatalf("cannot skip field %d: %v", number, protowire.ParseError(length))
			}
			raw = raw[length:]
		}
	}
}

func decodeAuditorUpdate(t *testing.T, raw []byte) *tpb.AuditorUpdate {
	t.Helper()
	update := &tpb.AuditorUpdate{}
	if err := proto.Unmarshal(raw, update); err != nil {
		t.Fatalf("urai kt.AuditorUpdate: %v", err)
	}
	return update
}

func decodeShouldFail(t *testing.T, raw []byte) vectorShouldFail {
	t.Helper()
	var out vectorShouldFail
	walkFields(t, raw, func(field protoField) {
		switch field.number {
		case 1:
			out.description = string(field.bytes)
		case 2:
			out.updates = append(out.updates, decodeAuditorUpdate(t, field.bytes))
		}
	})
	return out
}

func decodeShouldSucceed(t *testing.T, raw []byte) []vectorUpdateAndHash {
	t.Helper()
	var out []vectorUpdateAndHash
	walkFields(t, raw, func(field protoField) {
		if field.number != 1 {
			return
		}
		var entry vectorUpdateAndHash
		walkFields(t, field.bytes, func(inner protoField) {
			switch inner.number {
			case 1:
				entry.update = decodeAuditorUpdate(t, inner.bytes)
			case 2:
				entry.logRoot = inner.bytes
			}
		})
		out = append(out, entry)
	})
	return out
}

func loadTestVectors(t *testing.T) testVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "katie_test_vectors.pb"))
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}

	var out testVectors
	walkFields(t, raw, func(field protoField) {
		switch field.number {
		case 1:
			out.shouldFail = append(out.shouldFail, decodeShouldFail(t, field.bytes))
		case 2:
			out.shouldSucceed = decodeShouldSucceed(t, field.bytes)
		}
	})
	return out
}

func writeUint16LengthPrefixed(buffer *bytes.Buffer, value []byte) {
	_ = binary.Write(buffer, binary.BigEndian, uint16(len(value)))
	buffer.Write(value)
}

func TestVectorsShouldSucceed(t *testing.T) {
	vectors := loadTestVectors(t)
	if len(vectors.shouldSucceed) != 10 {
		t.Fatalf("should_succeed vector holds %d updates, want 10", len(vectors.shouldSucceed))
	}

	prefix := &condensedPrefixTree{}
	tree := &condensedLogTree{}

	for index, entry := range vectors.shouldSucceed {
		if entry.update == nil {
			t.Fatalf("update %d is empty in the vector", index)
		}
		update, err := auditorUpdateFromProto(entry.update)
		if err != nil {
			t.Fatalf("cannot read update %d: %v", index, err)
		}
		if err := prefix.apply(update, uint64(index)); err != nil {
			t.Fatalf("update %d rejected: %v", index, err)
		}
		if err := tree.addLeafNode(update.commitment, prefix.rootHash, uint64(index)); err != nil {
			t.Fatalf("update ke-%d: %v", index, err)
		}

		root, err := tree.rootHash()
		if err != nil {
			t.Fatalf("update ke-%d: %v", index, err)
		}
		if !bytes.Equal(root, entry.logRoot) {
			t.Fatalf("log tree root after update %d does not match the vector:\ngot %x\nwant %x",
				index, root, entry.logRoot)
		}
	}
}

func TestVectorsShouldFail(t *testing.T) {
	vectors := loadTestVectors(t)
	if len(vectors.shouldFail) == 0 {
		t.Fatal("should_fail vector is empty")
	}

	for _, vector := range vectors.shouldFail {
		t.Run(vector.description, func(t *testing.T) {
			prefix := &condensedPrefixTree{}
			tree := &condensedLogTree{}

			var failure error
			for index, raw := range vector.updates {
				update, err := auditorUpdateFromProto(raw)
				if err == nil {
					if err = prefix.apply(update, uint64(index)); err == nil {
						err = tree.addLeafNode(update.commitment, prefix.rootHash, uint64(index))
					}
				}
				if err != nil {
					failure = err
					break
				}
			}
			if failure == nil {
				t.Fatalf("update sequence %q ACCEPTED — should be rejected by the auditor", vector.description)
			}
		})
	}
}

func TestV2TreeHeadSignature(t *testing.T) {
	const (
		auditorName = "auditor-vektor"
		treeSize    = uint64(7)
		nowMs       = int64(1_793_000_000_000)
	)
	root := bytes.Repeat([]byte{0x5a}, 32)

	logKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create log key: %v", err)
	}
	auditorKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create auditor key: %v", err)
	}
	config := &transparency.PublicConfig{
		Mode:        transparency.ThirdPartyAuditing,
		SigKey:      logKey.PublicKey(),
		AuditorKeys: map[string]*mldsa.PublicKey{auditorName: auditorKey.PublicKey()},
		Now:         func() int64 { return nowMs },
	}

	head, raw, err := transparency.SignNewAuditorHead(auditorKey, config, treeSize, root, auditorName)
	if err != nil {
		t.Fatalf("SignNewAuditorHead: %v", err)
	}
	if head.TreeSize != treeSize || head.Timestamp != nowMs {
		t.Fatalf("head treeSize=%d timestamp=%d, want %d/%d", head.TreeSize, head.Timestamp, treeSize, nowMs)
	}
	if len(head.Signature) != transparency.MLDSA65SignatureSize {
		t.Fatalf("signature length = %d, want %d", len(head.Signature), transparency.MLDSA65SignatureSize)
	}

	buffer := &bytes.Buffer{}
	_ = binary.Write(buffer, binary.BigEndian, transparency.CiphersuiteV2)
	buffer.Write([]byte{byte(transparency.ThirdPartyAuditing)})
	writeUint16LengthPrefixed(buffer, logKey.PublicKey().Bytes())
	writeUint16LengthPrefixed(buffer, auditorKey.PublicKey().Bytes())
	_ = binary.Write(buffer, binary.BigEndian, treeSize)
	_ = binary.Write(buffer, binary.BigEndian, nowMs)
	buffer.Write(root)
	expectedInput := buffer.Bytes()

	if len(expectedInput) != 3959 {
		t.Fatalf("signed byte length = %d, want 3959", len(expectedInput))
	}
	if !bytes.Equal(expectedInput, raw) {
		t.Fatalf("signed bytes do not match:\ngot %x\nwant %x", raw, expectedInput)
	}
	if err := mldsa.Verify(auditorKey.PublicKey(), raw, head.Signature, &mldsa.Options{Context: transparency.AuditorContext}); err != nil {
		t.Fatalf("auditor signature cannot be verified: %v", err)
	}

	tampered := append([]byte(nil), raw...)
	tampered[len(tampered)-1] ^= 0xff
	if err := mldsa.Verify(auditorKey.PublicKey(), tampered, head.Signature, &mldsa.Options{Context: transparency.AuditorContext}); err == nil {
		t.Fatal("signature accepted for modified bytes")
	}
}
