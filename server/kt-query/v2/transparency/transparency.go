//
// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//

//go:generate protoc --go_out=. --go_opt=paths=source_relative --go-grpc_out=. --go-grpc_opt=paths=source_relative pb/transparency.proto

package transparency

import (
	"bytes"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	stdmath "math"
	"slices"
	"time"

	"github.com/hashicorp/go-metrics"

	commonerrors "github.com/signalapp/keytransparency/common-errors"
	"github.com/signalapp/keytransparency/crypto/commitments"
	"github.com/signalapp/keytransparency/db"
	"github.com/signalapp/keytransparency/tree"
	"github.com/signalapp/keytransparency/tree/log"
	"github.com/signalapp/keytransparency/tree/prefix"
	prefixpb "github.com/signalapp/keytransparency/tree/prefix/pb"
	"github.com/signalapp/keytransparency/tree/transparency/math"
	"github.com/signalapp/keytransparency/tree/transparency/pb"
)

type DeploymentMode uint8

const (
	ContactMonitoring DeploymentMode = iota + 1
	ThirdPartyManagement
	ThirdPartyAuditing
)

type PrivateConfig struct {
	Mode         DeploymentMode
	SigKey       *mldsa.PrivateKey
	AuditorKeys  map[string]*mldsa.PublicKey
	PrefixAesKey []byte
	OpeningKey   []byte
	Now          func() int64
}

func (c *PrivateConfig) Public() *PublicConfig {
	return &PublicConfig{
		Mode:        c.Mode,
		SigKey:      c.SigKey.PublicKey(),
		AuditorKeys: c.AuditorKeys,
		Now:         c.Now,
	}
}

func (c *PrivateConfig) nowMillis() int64 {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now().UnixMilli()
}

type PublicConfig struct {
	Mode        DeploymentMode
	SigKey      *mldsa.PublicKey
	AuditorKeys map[string]*mldsa.PublicKey
	Now         func() int64
}

func (c *PublicConfig) nowMillis() int64 {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now().UnixMilli()
}

type Tree struct {
	config     *PrivateConfig
	tx         db.TransparencyStore
	logTree    *log.Tree
	prefixTree *prefix.Tree

	cacheControl *db.PrefixCacheControl

	latest   *db.TransparencyTreeHead
	auditors map[string]*db.AuditorTreeHead
}

func NewTree(config *PrivateConfig, tx db.TransparencyStore) (*Tree, error) {
	latest, auditors, err := tx.GetHead()
	if err != nil {
		return nil, err
	}
	cacheControl := db.NewPrefixCacheControl(tx.PrefixStore())

	return &Tree{
		config:     config,
		tx:         tx,
		logTree:    log.NewTree(tx.LogStore()),
		prefixTree: prefix.NewTree(config.PrefixAesKey, cacheControl),

		cacheControl: cacheControl,

		latest:   latest,
		auditors: auditors,
	}, nil
}

func (t *Tree) GetTransparencyTreeHead() *db.TransparencyTreeHead {
	return t.latest
}

func (t *Tree) GetLogTree() *log.Tree                   { return t.logTree }
func (t *Tree) GetCacheControl() *db.PrefixCacheControl { return t.cacheControl }

func (t *Tree) AuditorHeads() map[string]*db.AuditorTreeHead {
	heads := make(map[string]*db.AuditorTreeHead, len(t.auditors))
	for name, head := range t.auditors {
		heads[name] = head.Clone()
	}
	return heads
}

func (t *Tree) fullTreeHead(req *pb.Consistency) (*pb.FullTreeHead, error) {
	var (
		last          [][]byte
		distinguished [][]byte
	)
	if req == nil {
		return nil, &commonerrors.ErrInvalidArgument{Field: "consistency", Message: "consistency cannot be nil"}
	}
	if req.Last != nil && *req.Last != t.latest.TreeSize {
		if *req.Last > t.latest.TreeSize {
			return nil, &commonerrors.ErrInvalidArgument{Field: "consistency.last", Message: "last observed non-distinguished tree size is greater than current tree size"}
		}
		if *req.Last == 0 {
			return nil, &commonerrors.ErrInvalidArgument{Field: "consistency.last", Message: "last observed non-distinguished tree size must be greater than zero"}
		}
		temp, err := t.logTree.GetConsistencyProof(*req.Last, t.latest.TreeSize)
		if err != nil {
			return nil, err
		}
		last = temp
	}
	if req.Distinguished != nil && *req.Distinguished != t.latest.TreeSize {
		if *req.Distinguished > t.latest.TreeSize {
			return nil, &commonerrors.ErrInvalidArgument{Field: "consistency.distinguished", Message: "last observed distinguished tree size is greater than current tree size"}
		}
		if *req.Distinguished == 0 {
			return nil, &commonerrors.ErrInvalidArgument{Field: "consistency.distinguished", Message: "last observed distinguished tree size must be greater than zero"}
		}
		temp, err := t.logTree.GetConsistencyProof(*req.Distinguished, t.latest.TreeSize)
		if err != nil {
			return nil, err
		}
		distinguished = temp
	}

	var auditorTreeHeads []*pb.FullAuditorTreeHead
	if len(t.auditors) > 0 {
		for auditorName, auditorTreeHead := range t.auditors {
			auditorPublicKey := publicKeyBytes(t.config.AuditorKeys[auditorName])
			if len(auditorPublicKey) == 0 {
				return nil, &tree.ErrInvalidTreeConfiguration{Field: "auditor public keys", Message: fmt.Sprintf("no auditor public key for auditor %s", auditorName)}
			}
			pbAuditorTreeHead := &pb.FullAuditorTreeHead{
				TreeHead: &pb.AuditorTreeHead{
					TreeSize:  auditorTreeHead.TreeSize,
					Timestamp: auditorTreeHead.Timestamp,
					Signature: auditorTreeHead.Signature,
				},
				PublicKey: auditorPublicKey,
			}

			if auditorTreeHead.TreeSize < t.latest.TreeSize {
				pbAuditorTreeHead.RootValue = auditorTreeHead.RootValue
				pbAuditorTreeHead.Consistency = auditorTreeHead.Consistency
			}
			auditorTreeHeads = append(auditorTreeHeads, pbAuditorTreeHead)
		}
	}

	var signatures []*pb.Signature
	for _, sig := range t.latest.Signatures {
		signature := &pb.Signature{
			Signature:        sig.Signature,
			AuditorPublicKey: sig.AuditorPublicKey,
		}
		signatures = append(signatures, signature)
	}

	return &pb.FullTreeHead{
		TreeHead: &pb.TreeHead{
			TreeSize:   t.latest.TreeSize,
			Timestamp:  t.latest.Timestamp,
			Signatures: signatures,
		},
		Last:                 last,
		Distinguished:        distinguished,
		FullAuditorTreeHeads: auditorTreeHeads,
	}, nil
}

func (t *Tree) updatedAuditorHeads(treeSize uint64) (map[string]*db.AuditorTreeHead, error) {
	if t.auditors == nil {
		return nil, nil
	}
	auditors := make(map[string]*db.AuditorTreeHead)
	for auditorName, auditorTreeHead := range t.auditors {
		var consistency [][]byte
		if treeSize > auditorTreeHead.TreeSize {
			var err error
			consistency, err = t.logTree.GetConsistencyProof(auditorTreeHead.TreeSize, treeSize)
			if err != nil {
				return nil, err
			}
		}
		auditor := &db.AuditorTreeHead{
			AuditorTransparencyTreeHead: db.AuditorTransparencyTreeHead{
				TreeSize:  auditorTreeHead.TreeSize,
				Timestamp: auditorTreeHead.Timestamp,
				Signature: auditorTreeHead.Signature,
			},
			RootValue:   auditorTreeHead.RootValue,
			Consistency: consistency,
		}
		auditors[auditorName] = auditor
	}
	return auditors, nil
}

func (t *Tree) search(index [32]byte, firstUpdatePosition, latestUpdatePosition uint64) (*pb.SearchProof, error) {
	ids, err := searchPath(firstUpdatePosition, latestUpdatePosition, t.latest.TreeSize)
	if err != nil {
		return nil, err
	}

	var searches []*prefix.Search
	for _, id := range ids {
		search, err := t.prefixTree.BatchSearch(id+1, index[:])
		if err != nil {
			return nil, err
		}
		searches = append(searches, search)
	}
	results, err := t.prefixTree.BatchExec(searches)
	if err != nil {
		return nil, err
	}

	var searchSteps []*pb.ProofStep
	for i, res := range results {
		commitment := res.Commitment
		if commitment == nil {
			commitment, err = fakeCommitment(t.config.OpeningKey, ids[i])
			if err != nil {
				return nil, err
			}
		}
		searchSteps = append(searchSteps, &pb.ProofStep{
			Prefix:     &pb.PrefixProof{Proof: res.Proof, Counter: res.Counter},
			Commitment: commitment,
		})
	}

	inclusion, err := t.logTree.GetBatchProof(ids, t.latest.TreeSize)
	if err != nil {
		return nil, err
	}

	return &pb.SearchProof{
		Pos:       firstUpdatePosition,
		Steps:     searchSteps,
		Inclusion: inclusion,
	}, nil
}

func (t *Tree) Search(req *pb.TreeSearchRequest) (*pb.TreeSearchResponse, error) {
	index := Index(req.SearchKey)

	res, err := t.prefixTree.Search(t.latest.TreeSize, index[:])
	if err != nil {
		return nil, err
	}

	firstUpdatePosition, latestUpdatePosition := res.FirstUpdatePosition, res.LatestUpdatePosition

	searchProof, err := t.search(index, firstUpdatePosition, latestUpdatePosition)
	if err != nil {
		return nil, err
	}
	raw, err := t.tx.Get(latestUpdatePosition)
	if err != nil {
		return nil, err
	}
	value, err := unmarshalUpdateValue(raw)
	if err != nil {
		return nil, err
	}

	fth, err := t.fullTreeHead(req.Consistency)
	if err != nil {
		return nil, err
	}
	return &pb.TreeSearchResponse{
		TreeHead: fth,
		Search:   searchProof,

		Opening: computeOpening(t.config.OpeningKey, latestUpdatePosition),
		Value:   value,
	}, nil
}

type previousValue struct {
	pos   uint64
	value []byte
}

type PreUpdateState struct {
	Req   *pb.UpdateRequest
	Index [32]byte
	Value []byte

	cache map[uint64][]byte
	prev  *previousValue
}

func (t *Tree) PreUpdate(req *pb.UpdateRequest) (*PreUpdateState, error) {
	index := Index(req.SearchKey)
	currValue, err := marshalUpdateValue(&pb.UpdateValue{Value: req.Value})
	if err != nil {
		return nil, err
	}

	t.cacheControl.StartTracking()

	pos, err := t.prefixTree.Trace(t.latest.TreeSize, [][]byte{index[:]})
	if err != nil {
		metrics.IncrCounterWithLabels([]string{"preupdate.error"}, 1, []metrics.Label{{Name: "source", Value: "prefix_tree"}})
		t.cacheControl.StopTracking()
		return nil, err
	}

	var prev *previousValue
	if pos[0] != stdmath.MaxUint64 {
		value, err := t.tx.Get(pos[0])
		if err != nil {
			metrics.IncrCounterWithLabels([]string{"preupdate.error"}, 1, []metrics.Label{{Name: "source", Value: "transparency_tree"}})
			t.cacheControl.StopTracking()
			return nil, err
		}
		prev = &previousValue{pos: pos[0], value: value}
	}

	cache := t.cacheControl.ExportCache()

	return &PreUpdateState{Req: req, Index: index, Value: currValue, cache: cache, prev: prev}, nil
}

type PostUpdateState struct {
	pre     *PreUpdateState
	opening []byte
	sr      *prefix.SearchResult
	head    *db.TransparencyTreeHead

	err error
}

func (p *PostUpdateState) Err() error {
	return p.err
}

func (t *Tree) PostUpdate(state *PostUpdateState) (*pb.UpdateResponse, error) {
	if state.err != nil {
		return nil, state.err
	}

	t.latest = state.head

	searchProof, err := t.search(state.pre.Index, state.sr.FirstUpdatePosition, state.sr.LatestUpdatePosition)
	if err != nil {
		return nil, err
	}
	t.cacheControl.StopTracking()

	fth, err := t.fullTreeHead(state.pre.Req.Consistency)
	if err != nil {
		return nil, err
	}
	return &pb.UpdateResponse{
		TreeHead: fth,
		Search:   searchProof,

		Opening: state.opening,
	}, nil
}

func (t *Tree) BatchUpdate(states []*PreUpdateState) ([]*PostUpdateState, error) {
	out := make([]*PostUpdateState, len(states))

	for _, state := range states {
		err := t.cacheControl.ImportCache(state.cache)
		if err != nil {
			return nil, err
		}
	}
	defer t.cacheControl.StopTracking()

	logEntryToVal := make(map[uint64][]byte)
	for _, state := range states {
		if state.prev != nil {
			if other, ok := logEntryToVal[state.prev.pos]; !ok {
				logEntryToVal[state.prev.pos] = state.prev.value
			} else if !bytes.Equal(other, state.prev.value) {
				return nil, errors.New("different values given for same log entry")
			}
		}
	}

	firstUpdate := make(map[[32]byte]int)
	lastUpdate := make(map[[32]byte]int)

	for i, state := range states {
		if _, ok := firstUpdate[state.Index]; !ok {
			firstUpdate[state.Index] = i
		}
		prev, ok := lastUpdate[state.Index]
		if ok && bytes.Equal(states[prev].Value, state.Value) {
			out[i] = &PostUpdateState{err: tree.ErrDuplicateUpdate}
			continue
		}
		lastUpdate[state.Index] = i
	}

	indices := make([][]byte, 0, len(firstUpdate))
	statesPos := make([]int, 0, len(firstUpdate))
	for index, i := range firstUpdate {
		indices = append(indices, index[:])
		statesPos = append(statesPos, i)
	}
	logEntries, err := t.prefixTree.Trace(t.latest.TreeSize, indices)
	if err != nil {
		return nil, err
	}
	for i, pos := range logEntries {
		if pos == stdmath.MaxUint64 {
			continue
		}
		prevVal, ok := logEntryToVal[pos]
		if ok {
			if bytes.Equal(states[statesPos[i]].Value, prevVal) {
				out[statesPos[i]] = &PostUpdateState{err: tree.ErrDuplicateUpdate}
			}
			continue
		}
		val, err := t.tx.Get(pos)
		if err != nil {
			return nil, err
		} else if bytes.Equal(states[statesPos[i]].Value, val) {
			out[statesPos[i]] = &PostUpdateState{err: tree.ErrDuplicateUpdate}
		}
	}

	remainingStates := make([]*PreUpdateState, 0, len(states))
	nilIndices := make([]int, 0, len(states))
	for i, post := range out {
		if post == nil {
			remainingStates = append(remainingStates, states[i])
			nilIndices = append(nilIndices, i)
		}
	}
	results, err := t.batchUpdate(remainingStates)
	if err != nil {
		return nil, err
	}
	for i, idx := range nilIndices {
		out[idx] = results[i]
	}
	return out, nil
}

func (t *Tree) batchUpdate(states []*PreUpdateState) ([]*PostUpdateState, error) {
	if len(states) == 0 {
		return nil, nil
	}

	openings := make([][]byte, len(states))
	entries := make([]prefix.Entry, len(states))
	for i, state := range states {
		treeSize := t.latest.TreeSize + uint64(i)

		opening := computeOpening(t.config.OpeningKey, treeSize)
		commitment, err := commitments.Commit(state.Req.SearchKey, state.Value, opening)
		if err != nil {
			return nil, err
		}

		openings[i] = opening
		entries[i] = prefix.Entry{Index: state.Index[:], Commitment: commitment}

		t.tx.Put(treeSize, state.Value)
	}

	roots, srs, err := t.prefixTree.BatchInsert(t.latest.TreeSize, entries, false)
	if err != nil {
		return nil, err
	}

	values := make([][]byte, len(states))
	for i := range states {
		values[i] = leafHash(roots[i], entries[i].Commitment)
	}
	logRoot, err := t.logTree.BatchAppend(t.latest.TreeSize, values)
	if err != nil {
		return nil, err
	}

	head, err := signNewHead(t.config, t.latest.TreeSize+uint64(len(states)), logRoot)
	if err != nil {
		return nil, err
	}

	var auditors map[string]*db.AuditorTreeHead
	if auditors, err = t.updatedAuditorHeads(head.TreeSize); err != nil {
		return nil, err
	} else if err := t.tx.Commit(head, auditors); err != nil {
		return nil, err
	}
	t.latest = head
	t.auditors = auditors

	out := make([]*PostUpdateState, len(states))
	for i, state := range states {
		out[i] = &PostUpdateState{state, openings[i], srs[i], head, nil}
	}
	return out, nil
}

func (t *Tree) UpdateSimple(req *pb.UpdateRequest) (*pb.UpdateResponse, error) {
	pre, err := t.PreUpdate(req)
	if err != nil {
		return nil, err
	}
	post, err := t.BatchUpdate([]*PreUpdateState{pre})
	if err != nil {
		return nil, err
	}
	return t.PostUpdate(post[0])
}

func (t *Tree) CanFakeUpdate() bool { return t.latest.TreeSize > 0 }

func (t *Tree) BatchUpdateFake(numUpdates int) error {
	fakeEntries := make([]prefix.Entry, numUpdates)

	for i := 0; i < numUpdates; i++ {
		commitment, err := fakeCommitment(t.config.OpeningKey, t.latest.TreeSize+uint64(i))
		if err != nil {
			return err
		}

		index := make([]byte, prefix.IndexLength)
		if _, err := rand.Read(index); err != nil {
			return fmt.Errorf("getting randomness: %w", err)
		}
		fakeEntries[i] = prefix.Entry{Index: index[:], Commitment: commitment}
	}

	roots, _, err := t.prefixTree.BatchInsert(t.latest.TreeSize, fakeEntries, true)
	if err != nil {
		return err
	}

	values := make([][]byte, numUpdates)
	for i := 0; i < numUpdates; i++ {
		values[i] = leafHash(roots[i], fakeEntries[i].Commitment)
	}

	logRoot, err := t.logTree.BatchAppend(t.latest.TreeSize, values)
	if err != nil {
		return err
	}

	head, err := signNewHead(t.config, t.latest.TreeSize+uint64(numUpdates), logRoot)
	if err != nil {
		return err
	}
	var auditors map[string]*db.AuditorTreeHead
	if auditors, err = t.updatedAuditorHeads(head.TreeSize); err != nil {
		return err
	} else if err := t.tx.Commit(head, auditors); err != nil {
		return err
	}
	t.latest = head
	t.auditors = auditors
	return nil
}

func (t *Tree) Monitor(req *pb.MonitorRequest) (*pb.MonitorResponse, error) {

	var verifySearches []*prefix.Search
	vrfOutput := make(map[string][32]byte)

	for _, key := range req.Keys {
		search, err := t.verifyMonitorKey(vrfOutput, key)
		if err != nil {
			return nil, err
		}
		verifySearches = append(verifySearches, []*prefix.Search{search}...)
	}

	verifyResults, err := t.prefixTree.BatchExec(verifySearches)
	if err != nil {
		return nil, err
	}

	var monitorSearches []*prefix.Search
	var monitorSizes []int
	var monitorEntries []uint64

	for i, key := range req.Keys {
		searches, entries, err := t.finishMonitoring(vrfOutput[string(key.SearchKey)], key, verifyResults[i])
		if err != nil {
			return nil, err
		}
		monitorSearches = append(monitorSearches, searches...)
		monitorSizes = append(monitorSizes, len(searches))
		monitorEntries = append(monitorEntries, entries...)
	}

	monitorResults, err := t.prefixTree.BatchExec(monitorSearches)
	if err != nil {
		return nil, err
	}

	var proofs []*pb.MonitorProof
	start := 0

	for _, size := range monitorSizes {
		end := start + size

		var proof pb.MonitorProof
		for i, sr := range monitorResults[start:end] {
			commitment := sr.Commitment
			if commitment == nil {
				commitment, err = fakeCommitment(t.config.OpeningKey, monitorEntries[start+i])
				if err != nil {
					return nil, err
				}
			}
			proof.Steps = append(proof.Steps, &pb.ProofStep{
				Prefix:     &pb.PrefixProof{Proof: sr.Proof, Counter: sr.Counter},
				Commitment: commitment,
			})
		}

		proofs = append(proofs, &proof)
		start = end
	}

	dedup := make(map[uint64]struct{})
	for _, entry := range monitorEntries {
		dedup[entry] = struct{}{}
	}
	var entries []uint64
	for entry := range dedup {
		entries = append(entries, entry)
	}
	inclusion, err := t.logTree.GetBatchProof(entries, t.latest.TreeSize)
	if err != nil {
		return nil, err
	}

	fth, err := t.fullTreeHead(req.Consistency)
	if err != nil {
		return nil, err
	}
	return &pb.MonitorResponse{
		TreeHead:  fth,
		Proofs:    proofs,
		Inclusion: inclusion,
	}, nil
}

func (t *Tree) verifyMonitorKey(vrfOutput map[string][32]byte, key *pb.MonitorKey) (*prefix.Search, error) {
	if _, ok := vrfOutput[string(key.SearchKey)]; ok {
		return nil, &commonerrors.ErrInvalidArgument{Field: "key.SearchKey", Message: "cannot monitor duplicate keys"}
	}

	if 32 != len(key.CommitmentIndex) {
		return nil, &commonerrors.ErrInvalidArgument{Field: "key.CommitmentIndex", Message: "commitment index must be 32 bytes"}
	}
	index := Index(key.SearchKey)
	if 1 != subtle.ConstantTimeCompare(index[:], key.CommitmentIndex) {
		return nil, &commonerrors.ErrPermissionDenied{Message: "commitment index does not match"}
	}
	vrfOutput[string(key.SearchKey)] = index

	if key.EntryPosition >= t.latest.TreeSize {
		return nil, &commonerrors.ErrInvalidArgument{Field: "key.EntryPosition", Message: "monitoring request is malformed: entry is past end of tree"}
	}

	search, err := t.prefixTree.BatchSearch(key.EntryPosition+1, index[:])
	if err != nil {
		return nil, err
	}

	return search, nil
}

func (t *Tree) finishMonitoring(index [32]byte, key *pb.MonitorKey, res *prefix.SearchResult) ([]*prefix.Search, []uint64, error) {
	if key.EntryPosition != res.LatestUpdatePosition {
		path := math.MonitoringPath(res.LatestUpdatePosition, res.FirstUpdatePosition, t.latest.TreeSize)
		if ok := slices.Contains(path, key.EntryPosition); !ok {
			return nil, nil, &commonerrors.ErrInvalidArgument{Field: "key.EntryPosition", Message: "monitoring request is malformed: entry not on monitoring path"}
		}
	}

	var searches []*prefix.Search
	var entries []uint64

	for _, x := range math.FullMonitoringPath(key.EntryPosition, res.FirstUpdatePosition, t.latest.TreeSize) {
		search, err := t.prefixTree.BatchSearch(x+1, index[:])
		if err != nil {
			return nil, nil, err
		}
		searches = append(searches, search)
		entries = append(entries, x)
	}

	return searches, entries, nil
}

func (t *Tree) Audit(start, limit uint64) ([]*pb.AuditorUpdate, bool, error) {
	if start > t.latest.TreeSize {
		return nil, false, tree.ErrOutOfRange
	} else if start == t.latest.TreeSize {
		return nil, false, nil
	} else if limit > 1000 {
		return nil, false, &commonerrors.ErrInvalidArgument{Field: "limit", Message: "max limit of 1000 entries per audit request"}
	}
	end := start + limit
	if end > t.latest.TreeSize {
		end = t.latest.TreeSize
	}
	logs, seeds, prevSeeds, err := t.prefixTree.LogEntries(start, end)
	if err != nil {
		return nil, false, err
	}

	var proofs []*pb.AuditorProof
	for i, log := range logs {
		if start == 0 && i == 0 {
			proofs = append(proofs, &pb.AuditorProof{
				Proof: &pb.AuditorProof_NewTree_{
					NewTree: &pb.AuditorProof_NewTree{},
				},
			})
		} else if log.Leaf == nil && len(log.Copath) > 0 {
			proofs = append(proofs, &pb.AuditorProof{
				Proof: &pb.AuditorProof_DifferentKey_{
					DifferentKey: &pb.AuditorProof_DifferentKey{
						Copath:  simpleCopath(log.Copath),
						OldSeed: prevSeeds[i],
					},
				},
			})
		} else if log.Leaf.Ctr == 0 {
			proofs = append(proofs, &pb.AuditorProof{
				Proof: &pb.AuditorProof_DifferentKey_{
					DifferentKey: &pb.AuditorProof_DifferentKey{
						Copath:  simpleCopath(log.Copath),
						OldSeed: prevSeeds[i],
					},
				},
			})
		} else {
			proofs = append(proofs, &pb.AuditorProof{
				Proof: &pb.AuditorProof_SameKey_{
					SameKey: &pb.AuditorProof_SameKey{
						Copath:   simpleCopath(log.Copath),
						Counter:  log.Leaf.Ctr - 1,
						Position: log.FirstUpdatePosition,
					},
				},
			})
		}
	}

	var out []*pb.AuditorUpdate
	for i, log := range logs {
		var commitment []byte
		if log.Leaf == nil {
			commitment, err = fakeCommitment(t.config.OpeningKey, start+uint64(i))
			if err != nil {
				return nil, false, err
			}
		} else {
			commitment = log.Leaf.Commitment
		}

		index := make([]byte, 32)
		copy(index, log.Index)

		out = append(out, &pb.AuditorUpdate{
			Real:       log.Leaf != nil,
			Index:      index,
			Seed:       seeds[i],
			Commitment: commitment,
			Proof:      proofs[i],
		})
	}
	return out, end < t.latest.TreeSize, nil
}

func simpleCopath(copath []*prefixpb.ParentNode) [][]byte {
	out := make([][]byte, 0)
	for _, entry := range copath {
		out = append(out, entry.Hash)
	}
	return out
}

func (t *Tree) SetAuditorHead(head *pb.AuditorTreeHead, auditorName string) error {
	if t.config.Mode != ThirdPartyAuditing {
		return &tree.ErrInvalidTreeConfiguration{Field: "tree mode", Message: "tree is not in third-party auditing mode"}
	} else if head == nil {
		return &commonerrors.ErrInvalidArgument{Field: "request", Message: "auditor tree head may not be nil"}
	}

	if head.TreeSize > t.latest.TreeSize {
		return &commonerrors.ErrInvalidArgument{Field: "TreeSize", Message: "auditor tree head may not be further along than service tree head"}
	} else if t.latest.TreeSize-head.TreeSize > entriesMaxBehind {
		return &commonerrors.ErrInvalidArgument{Field: "TreeSize", Message: "auditor tree head is too far behind service tree head"}
	} else if t.auditors[auditorName] != nil && head.TreeSize < t.auditors[auditorName].TreeSize {
		return &commonerrors.ErrInvalidArgument{Field: "TreeSize", Message: "auditor tree head can not be less than before"}
	}
	now, then := t.config.nowMillis(), head.Timestamp
	if now > then && now-then > timeAuditorMaxBehind.Milliseconds() {
		return &commonerrors.ErrInvalidArgument{Field: "Timestamp", Message: "auditor timestamp is too far behind current time"}
	} else if now < then && then-now > timeMaxAhead.Milliseconds() {
		return &commonerrors.ErrInvalidArgument{Field: "Timestamp", Message: "auditor timestamp is too far ahead of current time"}
	} else if t.auditors[auditorName] != nil && head.Timestamp < t.auditors[auditorName].Timestamp {
		return &commonerrors.ErrInvalidArgument{Field: "Timestamp", Message: "auditor timestamp can not be less than before"}
	}

	root, err := t.logTree.GetRoot(head.TreeSize)
	if err != nil {
		return err
	}
	temp := &pb.FullAuditorTreeHead{TreeHead: head}
	if auditorPublicKey, ok := t.config.AuditorKeys[auditorName]; !ok {
		return &tree.ErrInvalidTreeConfiguration{Field: fmt.Sprintf("%s auditor public key", auditorName), Message: fmt.Sprintf("failed to get auditor public key for auditor: %s", auditorName)}
	} else if err := verifyAuditorTreeHead(t.config.Public(), temp, root, publicKeyBytes(auditorPublicKey)); err != nil {
		return err
	}

	var consistency [][]byte
	if head.TreeSize < t.latest.TreeSize {
		consistency, err = t.logTree.GetConsistencyProof(head.TreeSize, t.latest.TreeSize)
		if err != nil {
			return err
		}
	}
	auditor := &db.AuditorTreeHead{
		AuditorTransparencyTreeHead: db.AuditorTransparencyTreeHead{
			TreeSize:  head.TreeSize,
			Timestamp: head.Timestamp,
			Signature: head.Signature,
		},
		RootValue:   root,
		Consistency: consistency,
	}

	old, exists := t.auditors[auditorName]
	t.auditors[auditorName] = auditor

	if err := t.tx.Commit(t.latest, t.auditors); err != nil {
		if exists {
			t.auditors[auditorName] = old
		} else {
			delete(t.auditors, auditorName)
		}
		return err
	}

	labels := []metrics.Label{{Name: "auditor", Value: auditorName}}
	metrics.SetGaugeWithLabels([]string{"set_auditor_head.signature_latency_seconds"}, float32(time.Duration(now-then)/time.Second), labels)
	metrics.SetGaugeWithLabels([]string{"set_auditor_head.tree_size"}, float32(head.TreeSize), labels)

	return nil
}

func searchPath(firstUpdatePosition, latestUpdatePosition, treeSize uint64) ([]uint64, error) {
	var ids []uint64

	guide := mostRecentProofGuide(firstUpdatePosition, treeSize)

	for {
		done, err := guide.done()
		if err != nil {
			return nil, err
		} else if done {
			break
		}
		id := guide.next()
		if id < latestUpdatePosition {
			guide.insert(id, 0)
		} else {
			guide.insert(id, 1)
		}
		ids = append(ids, id)
	}

	return ids, nil
}
