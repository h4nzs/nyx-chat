// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

// Ported from signalapp/key-transparency-auditor (AGPL-3.0, Copyright 2024 Signal Messenger, LLC).

package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"math/bits"
	"sort"
)

const (
	logLeafNodeDomainIndicator         = byte(0x00)
	logIntermediateNodeDomainIndicator = byte(0x01)
)

type logTreeNode struct {
	id   uint64
	hash []byte
}

type condensedLogTree struct {
	nodes []logTreeNode
}

func newCondensedLogTree(nodes []logTreeNode, numLogEntries uint64) (*condensedLogTree, error) {
	sorted := make([]logTreeNode, len(nodes))
	copy(sorted, nodes)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].id < sorted[j].id })

	maxLeafNodeID, err := logTreeMaxLeafNodeID(numLogEntries)
	if err != nil {
		return nil, err
	}
	if err := verifyLogTreeConsistentState(sorted, maxLeafNodeID); err != nil {
		return nil, err
	}
	return &condensedLogTree{nodes: sorted}, nil
}

func logTreeMaxLeafNodeID(numLogEntries uint64) (uint64, error) {
	if numLogEntries == 0 {
		return 0, errors.New("jumlah entri pohon log harus lebih besar dari 0")
	}
	return (numLogEntries - 1) * 2, nil
}

func (t *condensedLogTree) addLeafNode(commitment, prefixTreeRootHash []byte, position uint64) error {
	if len(commitment) != 32 {
		return fmt.Errorf("commitment harus 32 byte, dapat %d", len(commitment))
	}
	if len(prefixTreeRootHash) != 32 {
		return fmt.Errorf("root prefix tree harus 32 byte, dapat %d", len(prefixTreeRootHash))
	}

	maxLeafNodeID := position * 2
	currentHash := logTreeLeafHash(prefixTreeRootHash, commitment)
	currentNodeID := maxLeafNodeID
	currentLevel := uint64(0)

	for len(t.nodes) > 0 && logTreeLevel(t.nodes[len(t.nodes)-1].id) == currentLevel {
		node := t.nodes[len(t.nodes)-1]
		t.nodes = t.nodes[:len(t.nodes)-1]

		domain := logIntermediateNodeDomainIndicator
		if currentLevel == 0 {
			domain = logLeafNodeDomainIndicator
		}
		digest := sha256.New()
		digest.Write([]byte{domain})
		digest.Write(node.hash)
		digest.Write([]byte{domain})
		digest.Write(currentHash)
		currentHash = digest.Sum(nil)

		parent, err := logTreeParent(node.id, maxLeafNodeID)
		if err != nil {
			return err
		}
		currentNodeID = parent
		currentLevel++
	}

	t.nodes = append(t.nodes, logTreeNode{id: currentNodeID, hash: currentHash})
	return nil
}

func logTreeLeafHash(prefixTreeRootHash, commitment []byte) []byte {
	digest := sha256.New()
	digest.Write(prefixTreeRootHash)
	digest.Write(commitment)
	return digest.Sum(nil)
}

func (t *condensedLogTree) rootHash() ([]byte, error) {
	switch {
	case len(t.nodes) == 0:
		return nil, errors.New("tidak bisa menghitung root hash pohon log kosong")
	case len(t.nodes) == 1:
		return t.nodes[0].hash, nil
	}

	mostRecent := t.nodes[len(t.nodes)-1]
	rootHash := mostRecent.hash
	isLeaf := logTreeIsLeafNode(mostRecent.id)

	for index := len(t.nodes) - 2; index >= 0; index-- {
		node := t.nodes[index]
		digest := sha256.New()
		digest.Write([]byte{logIntermediateNodeDomainIndicator})
		digest.Write(node.hash)
		if isLeaf {
			digest.Write([]byte{logLeafNodeDomainIndicator})
		} else {
			digest.Write([]byte{logIntermediateNodeDomainIndicator})
		}
		digest.Write(rootHash)
		rootHash = digest.Sum(nil)
		isLeaf = false
	}
	return rootHash, nil
}

func verifyLogTreeConsistentState(nodes []logTreeNode, maxLeafNodeID uint64) error {
	expected, err := logTreeFullSubtreeRootNodeIDs(maxLeafNodeID)
	if err != nil {
		return err
	}
	if len(expected) != len(nodes) {
		return fmt.Errorf("jumlah simpul tersimpan %d, ingin %d untuk pohon berukuran ini", len(nodes), len(expected))
	}
	for index, id := range expected {
		if nodes[index].id != id {
			return fmt.Errorf("ID simpul ke-%d = %d, ingin %d (state tidak konsisten dengan ukuran pohon)", index, nodes[index].id, id)
		}
	}
	return nil
}

func logTreeIsFullSubtree(nodeID, maxLeafNodeID uint64) (bool, error) {
	if nodeID > maxLeafNodeID {
		return false, errors.New("simpul tidak ada di pohon berukuran ini")
	}
	expectedMaxLeafNodeID := nodeID + (uint64(1) << logTreeLevel(nodeID)) - 1
	return expectedMaxLeafNodeID <= maxLeafNodeID, nil
}

func logTreeFullSubtreeRootNodeIDs(maxLeafNodeID uint64) ([]uint64, error) {
	rootNodeID := logTreeRoot(maxLeafNodeID)
	var out []uint64
	for {
		full, err := logTreeIsFullSubtree(rootNodeID, maxLeafNodeID)
		if err != nil {
			return nil, err
		}
		if full {
			break
		}
		left, err := logTreeLeftChild(rootNodeID)
		if err != nil {
			return nil, err
		}
		out = append(out, left)
		right, err := logTreeRightChild(rootNodeID, maxLeafNodeID)
		if err != nil {
			return nil, err
		}
		rootNodeID = right
	}
	return append(out, rootNodeID), nil
}

func logTreeParent(nodeID, maxLeafNodeID uint64) (uint64, error) {
	if nodeID > maxLeafNodeID {
		return 0, errors.New("simpul tidak ada di pohon berukuran ini")
	}
	if nodeID == logTreeRoot(maxLeafNodeID) {
		return 0, errors.New("simpul akar tidak punya induk")
	}

	parentNodeID := logTreeRoot(maxLeafNodeID)
	for {
		var childNodeID uint64
		if nodeID < parentNodeID {
			left, err := logTreeLeftChild(parentNodeID)
			if err != nil {
				return 0, err
			}
			childNodeID = left
		} else {
			right, err := logTreeRightChild(parentNodeID, maxLeafNodeID)
			if err != nil {
				return 0, err
			}
			childNodeID = right
		}
		if childNodeID == nodeID {
			return parentNodeID, nil
		}
		parentNodeID = childNodeID
	}
}

func logTreeLeftChild(nodeID uint64) (uint64, error) {
	if logTreeIsLeafNode(nodeID) {
		return 0, errors.New("daun tidak punya anak")
	}
	return nodeID - (uint64(1) << (logTreeLevel(nodeID) - 1)), nil
}

func logTreeRightChild(nodeID, maxLeafNodeID uint64) (uint64, error) {
	if logTreeIsLeafNode(nodeID) {
		return 0, errors.New("daun tidak punya anak")
	}
	if nodeID > maxLeafNodeID {
		return 0, errors.New("pohon tidak memuat simpul dalam ini")
	}

	rightNodeID := nodeID + (uint64(1) << (logTreeLevel(nodeID) - 1))
	for rightNodeID > maxLeafNodeID {
		left, err := logTreeLeftChild(rightNodeID)
		if err != nil {
			return 0, err
		}
		rightNodeID = left
	}
	return rightNodeID, nil
}

func logTreeRoot(maxLeafNodeID uint64) uint64 {
	if maxLeafNodeID == 0 {
		return 0
	}
	return (uint64(1) << uint(bits.Len64(maxLeafNodeID)-1)) - 1
}

func logTreeLevel(nodeID uint64) uint64 {
	if logTreeIsLeafNode(nodeID) {
		return 0
	}
	return uint64(bits.TrailingZeros64(^nodeID))
}

func logTreeIsLeafNode(nodeID uint64) bool {
	return nodeID%2 == 0
}
