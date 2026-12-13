// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"errors"
	"fmt"

	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"
)

var errInvalidProof = errors.New("bukti audit tidak sah")

func invalidProof(format string, args ...any) error {
	return fmt.Errorf("%w: %s", errInvalidProof, fmt.Sprintf(format, args...))
}

type proofKind uint8

const (
	proofUnknown proofKind = iota
	proofNewTree
	proofDifferentKey
	proofSameKey
)

func (k proofKind) String() string {
	switch k {
	case proofNewTree:
		return "newTree"
	case proofDifferentKey:
		return "differentKey"
	case proofSameKey:
		return "sameKey"
	default:
		return "unknown"
	}
}

type auditorProof struct {
	kind                 proofKind
	copath               [][]byte
	oldSeed              []byte
	counter              uint32
	firstLogTreePosition uint64
}

type auditorUpdate struct {
	real            bool
	commitmentIndex []byte
	seed            []byte
	commitment      []byte
	proof           auditorProof
}

func (u auditorUpdate) String() string {
	return fmt.Sprintf("AuditorUpdate{real=%v index=%x seed=%x commitment=%x proof=%s copath=%d}",
		u.real, u.commitmentIndex, u.seed, u.commitment, u.proof.kind, len(u.proof.copath))
}

func auditorUpdateFromProto(raw *tpb.AuditorUpdate) (auditorUpdate, error) {
	var out auditorUpdate
	if raw == nil {
		return out, errors.New("update audit kosong")
	}

	out = auditorUpdate{
		real:            raw.GetReal(),
		commitmentIndex: raw.GetIndex(),
		seed:            raw.GetSeed(),
		commitment:      raw.GetCommitment(),
	}

	switch proof := raw.GetProof().GetProof().(type) {
	case *tpb.AuditorProof_NewTree_:
		out.proof = auditorProof{kind: proofNewTree}
	case *tpb.AuditorProof_DifferentKey_:
		out.proof = auditorProof{
			kind:    proofDifferentKey,
			copath:  proof.DifferentKey.GetCopath(),
			oldSeed: proof.DifferentKey.GetOldSeed(),
		}
	case *tpb.AuditorProof_SameKey_:
		out.proof = auditorProof{
			kind:                 proofSameKey,
			copath:               proof.SameKey.GetCopath(),
			counter:              proof.SameKey.GetCounter(),
			firstLogTreePosition: proof.SameKey.GetPosition(),
		}
	default:
		return out, errors.New("tipe proof tidak dikenal (mungkin proof tidak diisi)")
	}

	if err := validateUpdateShape(out); err != nil {
		return out, err
	}
	if out.proof.kind == proofDifferentKey && len(out.proof.oldSeed) != 16 {
		return out, fmt.Errorf("old seed proof differentKey harus 16 byte, dapat %d", len(out.proof.oldSeed))
	}
	return out, nil
}
