// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Ported from signalapp/key-transparency-auditor (AGPL-3.0, Copyright 2024 Signal Messenger, LLC).

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	prefixLeafNodeDomainIndicator         = byte(0x00)
	prefixIntermediateNodeDomainIndicator = byte(0x01)
	prefixStandInNodeDomainIndicator      = byte(0x02)

	prefixRootLevel = 0
	prefixLeafLevel = 256
)

type condensedPrefixTree struct {
	rootHash []byte
}

func (t *condensedPrefixTree) apply(update auditorUpdate, numLogEntries uint64) error {
	if err := t.verifyStartingRootHash(update, numLogEntries); err != nil {
		return err
	}

	var newRoot []byte
	var err error
	if update.real {
		newRoot, err = calculateNewRootHashForRealUpdate(update, numLogEntries)
	} else {
		newRoot, err = calculateNewRootHashForFakeUpdate(update)
	}
	if err != nil {
		return err
	}
	t.rootHash = newRoot
	return nil
}

func (t *condensedPrefixTree) verifyStartingRootHash(update auditorUpdate, numLogEntries uint64) error {
	if update.proof.kind == proofNewTree {
		if numLogEntries != 0 || len(t.rootHash) != 0 {
			return invalidProof("the auditor must have zero log entries and no root hash for a newTree proof")
		}
		return nil
	}

	if len(t.rootHash) == 0 {
		if numLogEntries == 0 {
			return invalidProof("first proof must be of type newTree")
		}
		return invalidProof("no stored root hash for this proof")
	}

	var rootHashFromProof []byte
	switch update.proof.kind {
	case proofDifferentKey:
		startingHash, err := calculateStandInHash(update.proof.oldSeed, len(update.proof.copath))
		if err != nil {
			return err
		}
		rootHashFromProof, err = calculateRootHash(startingHash, update.proof.oldSeed, update.commitmentIndex,
			update.proof.copath, len(update.proof.copath))
		if err != nil {
			return err
		}
	case proofSameKey:
		startingHash, err := calculatePrefixLeafHash(update.commitmentIndex, int32(update.proof.counter),
			update.proof.firstLogTreePosition)
		if err != nil {
			return err
		}
		rootHashFromProof, err = calculateRootHash(startingHash, update.seed, update.commitmentIndex,
			update.proof.copath, prefixLeafLevel)
		if err != nil {
			return err
		}
	default:
		return invalidProof("unknown proof type: %d", update.proof.kind)
	}

	if !bytes.Equal(t.rootHash, rootHashFromProof) {
		return invalidProof("the auditor's initial prefix tree root hash does not match the one from the log service "+
			"(update %d): want %x, got %x", numLogEntries, t.rootHash, rootHashFromProof)
	}
	return nil
}

func calculateNewRootHashForRealUpdate(update auditorUpdate, numLogEntries uint64) ([]byte, error) {
	var leafHash []byte
	var copath [][]byte
	var err error

	switch update.proof.kind {
	case proofNewTree:
		leafHash, err = calculatePrefixLeafHash(update.commitmentIndex, 0, numLogEntries)
		copath = nil
	case proofDifferentKey:
		leafHash, err = calculatePrefixLeafHash(update.commitmentIndex, 0, numLogEntries)
		copath = update.proof.copath
	case proofSameKey:
		leafHash, err = calculatePrefixLeafHash(update.commitmentIndex, int32(update.proof.counter)+1, update.proof.firstLogTreePosition)
		copath = update.proof.copath
	default:
		return nil, invalidProof("unknown proof type for a real update: %d", update.proof.kind)
	}
	if err != nil {
		return nil, err
	}

	return calculateRootHash(leafHash, update.seed, update.commitmentIndex, copath, prefixLeafLevel)
}

func calculateNewRootHashForFakeUpdate(update auditorUpdate) ([]byte, error) {
	var standInHash []byte
	var copath [][]byte
	var err error

	switch update.proof.kind {
	case proofNewTree:
		return nil, invalidProof("a newTree proof must not be given for a fake update")
	case proofDifferentKey:
		standInHash, err = calculateStandInHash(update.seed, len(update.proof.copath))
		if err != nil {
			return nil, err
		}
		copath = update.proof.copath
	case proofSameKey:
		return nil, invalidProof("a sameKey proof must not be given for a fake update")
	default:
		return nil, invalidProof("unknown proof type for a fake update: %d", update.proof.kind)
	}

	return calculateRootHash(standInHash, update.seed, update.commitmentIndex, copath, len(copath))
}

func calculateRootHash(startingHash, seed, commitmentIndex []byte, copath [][]byte, startingLevel int) ([]byte, error) {
	if len(startingHash) != 32 {
		return nil, errors.New("starting hash must be 32 bytes")
	}
	if len(seed) != 16 {
		return nil, errors.New("seed must be 16 bytes")
	}
	if len(commitmentIndex) != 32 {
		return nil, errors.New("index commitment must be 32 bytes")
	}
	for _, hash := range copath {
		if len(hash) != 32 {
			return nil, errors.New("inner node hash must be 32 bytes")
		}
	}
	if len(copath) > prefixLeafLevel || startingLevel <= prefixRootLevel || startingLevel > prefixLeafLevel {
		return nil, errors.New("invalid copath size or start level")
	}

	hash := startingHash
	var err error
	for level := startingLevel; level > prefixRootLevel; level-- {
		var siblingHash []byte
		if level <= len(copath) {
			siblingHash = copath[level-1]
		} else {
			siblingHash, err = calculateStandInHash(seed, level)
			if err != nil {
				return nil, err
			}
		}

		var left, right []byte
		if isCommitmentBitSet(commitmentIndex, level) {
			left, right = siblingHash, hash
		} else {
			left, right = hash, siblingHash
		}
		hash, err = calculatePrefixParentHash(left, right)
		if err != nil {
			return nil, err
		}
	}
	return hash, nil
}

func isCommitmentBitSet(commitmentIndex []byte, level int) bool {
	bitIndex := level - 1
	nthByte := commitmentIndex[bitIndex/8]
	rightShift := uint(7 - bitIndex%8)
	return ((nthByte >> rightShift) & 1) == 1
}

func calculatePrefixLeafHash(commitmentIndex []byte, updateCount int32, logTreePosition uint64) ([]byte, error) {
	if len(commitmentIndex) != 32 {
		return nil, errors.New("index commitment must be 32 bytes")
	}
	if updateCount < 0 {
		return nil, errors.New("update count must not be negative")
	}

	var countAndPosition [12]byte
	binary.BigEndian.PutUint32(countAndPosition[0:4], uint32(updateCount))
	binary.BigEndian.PutUint64(countAndPosition[4:12], logTreePosition)

	digest := sha256.New()
	digest.Write([]byte{prefixLeafNodeDomainIndicator})
	digest.Write(commitmentIndex)
	digest.Write(countAndPosition[:])
	return digest.Sum(nil), nil
}

func calculatePrefixParentHash(left, right []byte) ([]byte, error) {
	if len(left) != 32 || len(right) != 32 {
		return nil, errors.New("child hash must be 32 bytes")
	}
	digest := sha256.New()
	digest.Write([]byte{prefixIntermediateNodeDomainIndicator})
	digest.Write(left)
	digest.Write(right)
	return digest.Sum(nil), nil
}

func calculateStandInHash(seed []byte, level int) ([]byte, error) {
	if len(seed) != 16 {
		return nil, errors.New("seed must be 16 bytes")
	}
	if level <= prefixRootLevel || level > prefixLeafLevel {
		return nil, errors.New("level must be greater than 0 and at most 256")
	}

	digest := sha256.New()
	digest.Write([]byte{prefixStandInNodeDomainIndicator})
	digest.Write(seed)
	digest.Write([]byte{byte(level - 1)})
	return digest.Sum(nil), nil
}

// Length checks must run first: a broken log must not pass a comparison with the wrong length.
func validateUpdateShape(update auditorUpdate) error {
	if len(update.commitmentIndex) != 32 {
		return fmt.Errorf("update index must be 32 bytes, got %d", len(update.commitmentIndex))
	}
	if len(update.seed) != 16 {
		return fmt.Errorf("update seed must be 16 bytes, got %d", len(update.seed))
	}
	if len(update.commitment) != 32 {
		return fmt.Errorf("update commitment must be 32 bytes, got %d", len(update.commitment))
	}
	return nil
}
