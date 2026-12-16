// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"bytes"
	"crypto/sha256"
	"testing"
)

func TestNewCondensedLogTreeMengurutkanSimpul(t *testing.T) {
	nodes := []logTreeNode{
		{id: 9, hash: make([]byte, 32)},
		{id: 12, hash: make([]byte, 32)},
		{id: 3, hash: make([]byte, 32)},
	}
	tree, err := newCondensedLogTree(nodes, 7)
	if err != nil {
		t.Fatalf("newCondensedLogTree: %v", err)
	}

	want := []uint64{3, 9, 12}
	if len(tree.nodes) != len(want) {
		t.Fatalf("node count = %d, want %d", len(tree.nodes), len(want))
	}
	for index, id := range want {
		if tree.nodes[index].id != id {
			t.Fatalf("node %d = %d, want %d", index, tree.nodes[index].id, id)
		}
	}
}

func TestCondensedLogTreeRootHashKosongDitolak(t *testing.T) {
	tree := &condensedLogTree{}
	if _, err := tree.rootHash(); err == nil {
		t.Fatal("empty log tree root hash accepted — should be rejected")
	}
}

func TestAddLeafNodeDanRootHash(t *testing.T) {
	tree := &condensedLogTree{}
	digest := sha256.New()

	firstCommitment := bytes.Repeat([]byte{0x11}, 32)
	firstRoot := bytes.Repeat([]byte{0x22}, 32)
	if err := tree.addLeafNode(firstCommitment, firstRoot, 0); err != nil {
		t.Fatalf("add leaf 1: %v", err)
	}
	digest.Reset()
	digest.Write(firstRoot)
	digest.Write(firstCommitment)
	expectedFirstLeaf := digest.Sum(nil)

	if len(tree.nodes) != 1 || tree.nodes[0].id != 0 {
		t.Fatalf("nodes after leaf 1 = %+v, want one node id=0", tree.nodes)
	}
	if !bytes.Equal(tree.nodes[0].hash, expectedFirstLeaf) {
		t.Fatalf("first node hash does not match the manual calculation")
	}
	root, err := tree.rootHash()
	if err != nil {
		t.Fatalf("rootHash: %v", err)
	}
	if !bytes.Equal(root, expectedFirstLeaf) {
		t.Fatalf("a one-leaf tree root hash must equal its leaf hash")
	}

	secondCommitment := bytes.Repeat([]byte{0x33}, 32)
	secondRoot := bytes.Repeat([]byte{0x44}, 32)
	if err := tree.addLeafNode(secondCommitment, secondRoot, 1); err != nil {
		t.Fatalf("add leaf 2: %v", err)
	}
	digest.Reset()
	digest.Write(secondRoot)
	digest.Write(secondCommitment)
	expectedSecondLeaf := digest.Sum(nil)

	digest.Reset()
	digest.Write([]byte{logLeafNodeDomainIndicator})
	digest.Write(expectedFirstLeaf)
	digest.Write([]byte{logLeafNodeDomainIndicator})
	digest.Write(expectedSecondLeaf)
	expectedSecondRoot := digest.Sum(nil)

	if len(tree.nodes) != 1 || tree.nodes[0].id != 1 {
		t.Fatalf("nodes after leaf 2 = %+v, want one node id=1", tree.nodes)
	}
	if !bytes.Equal(tree.nodes[0].hash, expectedSecondRoot) {
		t.Fatal("node hash after leaf 2 does not match the manual count")
	}

	thirdCommitment := bytes.Repeat([]byte{0x55}, 32)
	thirdRoot := bytes.Repeat([]byte{0x66}, 32)
	if err := tree.addLeafNode(thirdCommitment, thirdRoot, 2); err != nil {
		t.Fatalf("add leaf 3: %v", err)
	}
	digest.Reset()
	digest.Write(thirdRoot)
	digest.Write(thirdCommitment)
	expectedThirdLeaf := digest.Sum(nil)

	digest.Reset()
	digest.Write([]byte{logIntermediateNodeDomainIndicator})
	digest.Write(expectedSecondRoot)
	digest.Write([]byte{logLeafNodeDomainIndicator})
	digest.Write(expectedThirdLeaf)
	expectedThirdRoot := digest.Sum(nil)

	if len(tree.nodes) != 2 || tree.nodes[0].id != 1 || tree.nodes[1].id != 4 {
		t.Fatalf("nodes after leaf 3 = %+v, want ids 1 and 4", tree.nodes)
	}
	if !bytes.Equal(tree.nodes[0].hash, expectedSecondRoot) {
		t.Fatal("node hash id=1 changed after the third leaf")
	}
	if !bytes.Equal(tree.nodes[1].hash, expectedThirdLeaf) {
		t.Fatal("node hash id=4 is not the third leaf hash")
	}
	root, err = tree.rootHash()
	if err != nil {
		t.Fatalf("rootHash: %v", err)
	}
	if !bytes.Equal(root, expectedThirdRoot) {
		t.Fatal("root hash after three leaves does not match the manual count")
	}
}

func TestCondensedLogTreeBatasNolDitolak(t *testing.T) {
	if _, err := logTreeMaxLeafNodeID(0); err == nil {
		t.Fatal("entry count 0 accepted — should be rejected")
	}
	if _, err := newCondensedLogTree([]logTreeNode{{id: 0, hash: make([]byte, 32)}}, 0); err == nil {
		t.Fatal("state without entries accepted — should be rejected")
	}
}

func TestIsFullSubtree(t *testing.T) {
	cases := []struct {
		nodeID        uint64
		maxLeafNodeID uint64
		expected      bool
	}{
		{0, 0, true},
		{3, 4, false},
		{3, 12, true},
		{9, 12, true},
	}
	for _, testCase := range cases {
		got, err := logTreeIsFullSubtree(testCase.nodeID, testCase.maxLeafNodeID)
		if err != nil {
			t.Fatalf("isFullSubtree(%d, %d): %v", testCase.nodeID, testCase.maxLeafNodeID, err)
		}
		if got != testCase.expected {
			t.Fatalf("isFullSubtree(%d, %d) = %v, want %v", testCase.nodeID, testCase.maxLeafNodeID, got, testCase.expected)
		}
	}

	if _, err := logTreeIsFullSubtree(5, 4); err == nil {
		t.Fatal("node outside the tree accepted — should be rejected")
	}
}

func TestFullSubtreeRootNodeIDs(t *testing.T) {
	cases := []struct {
		maxLeafNodeID uint64
		expected      []uint64
	}{
		{0, []uint64{0}},
		{2, []uint64{1}},
		{4, []uint64{1, 4}},
		{6, []uint64{3}},
		{8, []uint64{3, 8}},
		{12, []uint64{3, 9, 12}},
	}
	for _, testCase := range cases {
		got, err := logTreeFullSubtreeRootNodeIDs(testCase.maxLeafNodeID)
		if err != nil {
			t.Fatalf("fullSubtreeRootNodeIDs(%d): %v", testCase.maxLeafNodeID, err)
		}
		if len(got) != len(testCase.expected) {
			t.Fatalf("fullSubtreeRootNodeIDs(%d) = %v, want %v", testCase.maxLeafNodeID, got, testCase.expected)
		}
		for index, id := range testCase.expected {
			if got[index] != id {
				t.Fatalf("fullSubtreeRootNodeIDs(%d) = %v, want %v", testCase.maxLeafNodeID, got, testCase.expected)
			}
		}
	}
}

func TestMaxLeafNodeID(t *testing.T) {
	cases := []struct {
		numLogEntries uint64
		expected      uint64
	}{
		{1, 0},
		{2, 2},
		{3, 4},
		{6, 10},
	}
	for _, testCase := range cases {
		got, err := logTreeMaxLeafNodeID(testCase.numLogEntries)
		if err != nil {
			t.Fatalf("maxLeafNodeID(%d): %v", testCase.numLogEntries, err)
		}
		if got != testCase.expected {
			t.Fatalf("maxLeafNodeID(%d) = %d, want %d", testCase.numLogEntries, got, testCase.expected)
		}
	}
}

func TestVerifyLogTreeConsistentState(t *testing.T) {
	node := func(id uint64) logTreeNode { return logTreeNode{id: id, hash: make([]byte, 32)} }

	cases := []struct {
		nodes         []logTreeNode
		maxLeafNodeID uint64
		consistent    bool
	}{
		{[]logTreeNode{node(0)}, 0, true},
		{[]logTreeNode{node(1)}, 2, true},
		{[]logTreeNode{node(1), node(4)}, 4, true},
		{[]logTreeNode{node(3), node(9), node(12)}, 12, true},
		{[]logTreeNode{node(3), node(9)}, 12, false},
		{[]logTreeNode{node(3), node(12), node(9)}, 12, false},
	}
	for index, testCase := range cases {
		err := verifyLogTreeConsistentState(testCase.nodes, testCase.maxLeafNodeID)
		if testCase.consistent && err != nil {
			t.Fatalf("case %d: consistent state rejected: %v", index, err)
		}
		if !testCase.consistent && err == nil {
			t.Fatalf("case %d: inconsistent state accepted", index)
		}
	}
}

func TestNavigasiPohonLog(t *testing.T) {
	t.Run("left child", func(t *testing.T) {
		cases := map[uint64]uint64{1: 0, 3: 1, 7: 3, 9: 8}
		for nodeID, expected := range cases {
			got, err := logTreeLeftChild(nodeID)
			if err != nil {
				t.Fatalf("leftChild(%d): %v", nodeID, err)
			}
			if got != expected {
				t.Fatalf("leftChild(%d) = %d, want %d", nodeID, got, expected)
			}
		}
		if _, err := logTreeLeftChild(4); err == nil {
			t.Fatal("leaf accepted as an inner node")
		}
	})

	t.Run("right child", func(t *testing.T) {
		cases := []struct {
			nodeID, maxLeafNodeID, expected uint64
		}{
			{1, 2, 2},
			{3, 4, 4},
			{3, 6, 5},
			{7, 8, 8},
			{7, 10, 9},
		}
		for _, testCase := range cases {
			got, err := logTreeRightChild(testCase.nodeID, testCase.maxLeafNodeID)
			if err != nil {
				t.Fatalf("rightChild(%d, %d): %v", testCase.nodeID, testCase.maxLeafNodeID, err)
			}
			if got != testCase.expected {
				t.Fatalf("rightChild(%d, %d) = %d, want %d", testCase.nodeID, testCase.maxLeafNodeID, got, testCase.expected)
			}
		}
		if _, err := logTreeRightChild(4, 4); err == nil {
			t.Fatal("leaf accepted as an inner node")
		}
		if _, err := logTreeRightChild(5, 4); err == nil {
			t.Fatal("node outside the tree accepted")
		}
	})

	t.Run("parent", func(t *testing.T) {
		cases := []struct {
			nodeID, maxLeafNodeID, expected uint64
		}{
			{0, 2, 1},
			{2, 4, 1},
			{3, 10, 7},
			{7, 16, 15},
		}
		for _, testCase := range cases {
			got, err := logTreeParent(testCase.nodeID, testCase.maxLeafNodeID)
			if err != nil {
				t.Fatalf("parent(%d, %d): %v", testCase.nodeID, testCase.maxLeafNodeID, err)
			}
			if got != testCase.expected {
				t.Fatalf("parent(%d, %d) = %d, want %d", testCase.nodeID, testCase.maxLeafNodeID, got, testCase.expected)
			}
		}
		if _, err := logTreeParent(3, 4); err == nil {
			t.Fatal("root accepted as a node with a parent")
		}
		if _, err := logTreeParent(11, 10); err == nil {
			t.Fatal("node outside the tree accepted")
		}
	})

	t.Run("root", func(t *testing.T) {
		cases := map[uint64]uint64{0: 0, 2: 1, 4: 3, 6: 3, 10: 7}
		for maxLeafNodeID, expected := range cases {
			if got := logTreeRoot(maxLeafNodeID); got != expected {
				t.Fatalf("root(%d) = %d, want %d", maxLeafNodeID, got, expected)
			}
		}
	})

	t.Run("level", func(t *testing.T) {
		cases := map[uint64]uint64{0: 0, 2: 0, 1: 1, 5: 1, 3: 2, 11: 2, 7: 3}
		for nodeID, expected := range cases {
			if got := logTreeLevel(nodeID); got != expected {
				t.Fatalf("level(%d) = %d, want %d", nodeID, got, expected)
			}
		}
	})

	t.Run("leaf node", func(t *testing.T) {
		cases := map[uint64]bool{0: true, 16: true, 1: false, 15: false}
		for nodeID, expected := range cases {
			if got := logTreeIsLeafNode(nodeID); got != expected {
				t.Fatalf("isLeafNode(%d) = %v, want %v", nodeID, got, expected)
			}
		}
	})
}

func TestAddLeafNodeMenolakHashPendek(t *testing.T) {
	tree := &condensedLogTree{}
	if err := tree.addLeafNode(make([]byte, 31), make([]byte, 32), 0); err == nil {
		t.Fatal("31-byte commitment accepted")
	}
	if err := tree.addLeafNode(make([]byte, 32), make([]byte, 31), 0); err == nil {
		t.Fatal("31-byte prefix tree root accepted")
	}
}
