//
// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//

package transparency

import (
	"errors"
	"sort"

	"github.com/signalapp/keytransparency/tree/sharedmath"
	"github.com/signalapp/keytransparency/tree/transparency/math"
)

type idCtrPair struct {
	id  uint64
	ctr uint32
}

type idCtrSlice []idCtrPair

func (s idCtrSlice) Len() int           { return len(s) }
func (s idCtrSlice) Less(i, j int) bool { return s[i].id < s[j].id }
func (s idCtrSlice) Swap(i, j int)      { s[i], s[j] = s[j], s[i] }

type proofGuide struct {
	firstUpdatePosition, treeSize uint64
	targetCtr                     uint32
	ids                           []uint64

	sorted idCtrSlice

	frontier bool
}

func mostRecentProofGuide(firstUpdatePosition, treeSize uint64) *proofGuide {
	frontier := []uint64{math.Root(firstUpdatePosition, treeSize)}
	for frontier[len(frontier)-1] != treeSize-1 {
		frontier = append(frontier, math.Right(frontier[len(frontier)-1], firstUpdatePosition, treeSize))
	}
	return &proofGuide{firstUpdatePosition: firstUpdatePosition, treeSize: treeSize, ids: frontier, frontier: true}
}

func (pg *proofGuide) done() (bool, error) {
	if len(pg.ids) > len(pg.sorted) {
		return false, nil
	}
	sort.Sort(pg.sorted)

	for i := 1; i < len(pg.sorted); i++ {
		if pg.sorted[i-1].ctr > pg.sorted[i].ctr {
			return false, errors.New("set of counters given is not monotonic")
		}
	}

	var last uint64
	if pg.frontier {
		pg.targetCtr = pg.sorted[len(pg.sorted)-1].ctr

		for i := 0; i < len(pg.sorted); i++ {
			if pg.sorted[i].ctr == pg.targetCtr {
				last = pg.sorted[i].id

				break
			}
		}

		pg.frontier = false
	} else {
		last = pg.ids[len(pg.ids)-1]
	}
	if sharedmath.IsLeaf(last) {
		return true, nil
	}

	var ctr uint32
	for _, pair := range pg.sorted {
		if pair.id == last {
			ctr = pair.ctr
			break
		}
	}

	if ctr < pg.targetCtr {
		if last == pg.treeSize-1 {
			return true, nil
		}
		pg.ids = append(pg.ids, math.Right(last, pg.firstUpdatePosition, pg.treeSize))
	} else {
		if last == pg.firstUpdatePosition {
			return true, nil
		}
		pg.ids = append(pg.ids, math.Left(last, pg.firstUpdatePosition, pg.treeSize))
	}
	return false, nil
}

func (pg *proofGuide) next() uint64 { return pg.ids[len(pg.sorted)] }

func (pg *proofGuide) insert(id uint64, ctr uint32) {
	pg.sorted = append(pg.sorted, idCtrPair{id, ctr})
}

func (pg *proofGuide) final() int {
	if pg.frontier {
		panic("unexpected error")
	}

	smallest := 0
	for pg.sorted[smallest].ctr < pg.targetCtr {
		smallest++
	}
	if pg.sorted[smallest].ctr != pg.targetCtr {
		return -1
	}

	for i := 0; i < len(pg.ids); i++ {
		if pg.ids[i] == pg.sorted[smallest].id {
			return i
		}
	}
	panic("unexpected error")
}
