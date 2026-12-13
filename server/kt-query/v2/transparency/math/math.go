//
// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//

package math

import (
	"github.com/signalapp/keytransparency/tree/sharedmath"
)

func moveWithin(entryId, start, treeSize uint64) uint64 {
	for entryId < start || entryId >= treeSize {
		if entryId < start {
			entryId = sharedmath.RightStep(entryId)
		} else {
			entryId = sharedmath.Left(entryId)
		}
	}
	return entryId
}

func Root(start, treeSize uint64) uint64 {
	globalRoot := uint64((1 << sharedmath.Log2(treeSize)) - 1)
	return moveWithin(globalRoot, start, treeSize)
}

func Left(entryId, start, treeSize uint64) uint64 {
	return moveWithin(sharedmath.Left(entryId), start, treeSize)
}

func Right(entryId, start, treeSize uint64) uint64 {
	return moveWithin(sharedmath.RightStep(entryId), start, treeSize)
}

func directPath(entryId, start, treeSize uint64) []uint64 {
	rootId := Root(start, treeSize)
	if entryId == rootId {
		return []uint64{}
	}

	d := []uint64{}
	for entryId != rootId {
		entryId = sharedmath.Parent(entryId, treeSize)
		d = append(d, entryId)
	}
	return d
}

func MonitoringPath(entryId, start, treeSize uint64) []uint64 {
	var path []uint64

	for _, parent := range directPath(entryId, start, treeSize) {
		if parent > entryId {
			path = append(path, parent)
		}
	}

	return path
}

func monitoringFrontier(entryIds map[uint64]struct{}, start, treeSize uint64) []uint64 {
	frontier := []uint64{Root(start, treeSize)}
	for frontier[len(frontier)-1] != treeSize-1 {
		frontier = append(frontier, Right(frontier[len(frontier)-1], start, treeSize))
	}

	for i := len(frontier) - 1; i >= 0; i-- {
		if _, ok := entryIds[frontier[i]]; ok {
			return frontier[i+1:]
		}
	}
	panic("unreachable")
}

func FullMonitoringPath(entryId uint64, start, treeSize uint64) []uint64 {
	var path []uint64
	dedup := make(map[uint64]struct{})

	for _, x := range MonitoringPath(entryId, start, treeSize) {
		if _, ok := dedup[x]; ok {
			continue
		}
		dedup[x] = struct{}{}

		path = append(path, x)
	}
	dedup[entryId] = struct{}{}

	for _, x := range monitoringFrontier(dedup, start, treeSize) {
		path = append(path, x)
	}

	return path
}
