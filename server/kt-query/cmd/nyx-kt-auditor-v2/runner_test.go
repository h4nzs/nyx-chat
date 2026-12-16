// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"crypto/mldsa"
	"errors"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/signalapp/keytransparency/cmd/kt-server/pb"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"

	transparency "github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
)

const testAuditorName = "auditor-uji"

type fakeAuditorClient struct {
	updates     []*tpb.AuditorUpdate
	auditStarts []uint64
	heads       []*tpb.AuditorTreeHead
	headErr     error
}

func (f *fakeAuditorClient) TreeSize(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.TreeSizeResponse, error) {
	return &pb.TreeSizeResponse{TreeSize: uint64(len(f.updates))}, nil
}

func (f *fakeAuditorClient) Audit(_ context.Context, request *pb.AuditRequest, _ ...grpc.CallOption) (*pb.AuditResponse, error) {
	f.auditStarts = append(f.auditStarts, request.GetStart())

	start := request.GetStart()
	if start > uint64(len(f.updates)) {
		return &pb.AuditResponse{}, nil
	}
	end := start + request.GetLimit()
	if end > uint64(len(f.updates)) {
		end = uint64(len(f.updates))
	}
	return &pb.AuditResponse{
		Updates: f.updates[start:end],
		More:    end < uint64(len(f.updates)),
	}, nil
}

func (f *fakeAuditorClient) SetAuditorHead(_ context.Context, head *tpb.AuditorTreeHead, _ ...grpc.CallOption) (*emptypb.Empty, error) {
	if f.headErr != nil {
		return nil, f.headErr
	}
	f.heads = append(f.heads, head)
	return &emptypb.Empty{}, nil
}

type fakeStateStore struct {
	stored     *auditorState
	storeCalls int
	loadErr    error
	storeErr   error
}

func (f *fakeStateStore) load() (*auditorState, error) {
	if f.loadErr != nil {
		return nil, f.loadErr
	}
	return f.stored, nil
}

func (f *fakeStateStore) store(state *auditorState) error {
	if f.storeErr != nil {
		return f.storeErr
	}
	copied := &auditorState{
		totalUpdatesProcessed: state.totalUpdatesProcessed,
		prefixTreeRootHash:    append([]byte(nil), state.prefixTreeRootHash...),
		logTreeNodes:          append([]logTreeNode(nil), state.logTreeNodes...),
	}
	f.stored = copied
	f.storeCalls++
	return nil
}

func testPublicConfig(t *testing.T, publicKey *mldsa.PublicKey) *transparency.PublicConfig {
	t.Helper()
	sigKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create signing key: %v", err)
	}
	return &transparency.PublicConfig{
		Mode:        transparency.ThirdPartyAuditing,
		SigKey:      sigKey.PublicKey(),
		AuditorKeys: map[string]*mldsa.PublicKey{testAuditorName: publicKey},
	}
}

type runnerFixture struct {
	runner *auditorRunner
	client *fakeAuditorClient
	state  *fakeStateStore
	clock  *time.Time
}

func newRunnerFixture(t *testing.T, updates []*tpb.AuditorUpdate, signaturePageSize uint64, signatureInterval time.Duration) runnerFixture {
	t.Helper()
	return newRunnerFixtureWithBatch(t, updates, auditMaxBatchSize, signaturePageSize, signatureInterval)
}

func newRunnerFixtureWithBatch(t *testing.T, updates []*tpb.AuditorUpdate, batchSize, signaturePageSize uint64, signatureInterval time.Duration) runnerFixture {
	t.Helper()

	privateKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create auditor key: %v", err)
	}
	publicKey := privateKey.PublicKey()

	client := &fakeAuditorClient{updates: updates}
	store := &fakeStateStore{}
	clock := time.Unix(0, 0)

	runner, err := newAuditorRunner(
		testAuditorName, privateKey, testPublicConfig(t, publicKey), client, store,
		batchSize, time.Minute, signatureInterval, signaturePageSize,
		func() time.Time { return clock }, func(string, ...any) {},
	)
	if err != nil {
		t.Fatalf("bangun runner: %v", err)
	}
	return runnerFixture{runner: runner, client: client, state: store, clock: &clock}
}

func successVectorUpdates(t *testing.T) []*tpb.AuditorUpdate {
	t.Helper()
	vectors := loadTestVectors(t)
	updates := make([]*tpb.AuditorUpdate, 0, len(vectors.shouldSucceed))
	for _, entry := range vectors.shouldSucceed {
		updates = append(updates, entry.update)
	}
	return updates
}

func TestRunnerSendsHeadAfterSignaturePageSize(t *testing.T) {
	updates := successVectorUpdates(t)
	fixture := newRunnerFixture(t, updates, 3, time.Hour)
	if err := fixture.runner.loadState(); err != nil {
		t.Fatalf("loadState: %v", err)
	}

	processed, err := fixture.runner.runOnce(context.Background())
	if err != nil {
		t.Fatalf("runOnce: %v", err)
	}
	if processed != 10 {
		t.Fatalf("processed updates = %d, want 10", processed)
	}
	if len(fixture.client.heads) != 3 {
		t.Fatalf("tree head sent %d times, want 3", len(fixture.client.heads))
	}
	if got := fixture.client.heads[0].GetTreeSize(); got != 3 {
		t.Fatalf("first tree-head tree size = %d, want 3", got)
	}
	if fixture.state.storeCalls != 3 {
		t.Fatalf("state saved %d times, want 3", fixture.state.storeCalls)
	}
	if fixture.state.stored == nil || fixture.state.stored.totalUpdatesProcessed != 9 {
		t.Fatalf("stored state = %+v, want totalUpdatesProcessed=9", fixture.state.stored)
	}
}

func TestRunnerSendsHeadAfterInterval(t *testing.T) {
	updates := successVectorUpdates(t)

	t.Run("before cadence", func(t *testing.T) {
		fixture := newRunnerFixture(t, updates, 100, 5*time.Minute)
		if err := fixture.runner.loadState(); err != nil {
			t.Fatalf("loadState: %v", err)
		}
		*fixture.clock = time.Unix(0, 0).Add(30 * time.Second)

		if _, err := fixture.runner.runOnce(context.Background()); err != nil {
			t.Fatalf("runOnce: %v", err)
		}
		if len(fixture.client.heads) != 0 {
			t.Fatalf("tree head sent %d times, want 0 before cadence", len(fixture.client.heads))
		}
	})

	t.Run("after the cadence, with no new update", func(t *testing.T) {
		fixture := newRunnerFixture(t, updates, 100, 5*time.Minute)
		if err := fixture.runner.loadState(); err != nil {
			t.Fatalf("loadState: %v", err)
		}
		if _, err := fixture.runner.runOnce(context.Background()); err != nil {
			t.Fatalf("first runOnce: %v", err)
		}
		if len(fixture.client.heads) != 0 {
			t.Fatalf("tree head sent %d times before cadence", len(fixture.client.heads))
		}

		*fixture.clock = time.Unix(0, 0).Add(5 * time.Minute)
		fixture.client.updates = nil
		if _, err := fixture.runner.runOnce(context.Background()); err != nil {
			t.Fatalf("second runOnce: %v", err)
		}
		if len(fixture.client.heads) != 1 {
			t.Fatalf("tree head sent %d times, want 1 after cadence", len(fixture.client.heads))
		}
		if got := fixture.client.heads[0].GetTreeSize(); got != uint64(len(updates)) {
			t.Fatalf("tree size = %d, want %d", got, len(updates))
		}
	})
}

func TestRunnerTidakMenyimpanStateBilaHeadDitolak(t *testing.T) {
	updates := successVectorUpdates(t)
	fixture := newRunnerFixture(t, updates, 1, time.Hour)
	fixture.client.headErr = errors.New("auditor not configured")
	if err := fixture.runner.loadState(); err != nil {
		t.Fatalf("loadState: %v", err)
	}

	if _, err := fixture.runner.runOnce(context.Background()); err == nil {
		t.Fatal("runOnce succeeded even though SetAuditorHead failed")
	}
	if fixture.state.storeCalls != 0 {
		t.Fatalf("state saved %d times even though tree head was rejected — auditor position could skip ahead", fixture.state.storeCalls)
	}
}

func TestRunnerBerhentiSaatBuktiTidakKonsisten(t *testing.T) {
	updates := successVectorUpdates(t)
	corrupted := make([]*tpb.AuditorUpdate, len(updates))
	for index, update := range updates {
		corrupted[index] = update
	}
	differentKey := corrupted[1].GetProof().GetDifferentKey()
	if differentKey == nil {
		t.Fatal("the second vector does not use a differentKey proof — this test needs an update")
	}
	differentKey.OldSeed[0] ^= 0x01

	fixture := newRunnerFixture(t, corrupted, 1, time.Hour)
	if err := fixture.runner.loadState(); err != nil {
		t.Fatalf("loadState: %v", err)
	}

	_, err := fixture.runner.runOnce(context.Background())
	if err == nil {
		t.Fatal("runOnce succeeded even though the proof was corrupted")
	}
	if !errors.Is(err, errInvalidProof) {
		t.Fatalf("error = %v, want a wrapped errInvalidProof", err)
	}
	for index, head := range fixture.client.heads {
		if head.GetTreeSize() > 1 {
			t.Fatalf("tree head %d signed treeSize=%d even though update 1 failed", index, head.GetTreeSize())
		}
	}
	if fixture.state.storeCalls != len(fixture.client.heads) {
		t.Fatalf("state saved %d times for %d tree heads", fixture.state.storeCalls, len(fixture.client.heads))
	}
	if fixture.runner.totalUpdatesProcessed != 1 {
		t.Fatalf("auditor position = %d, want 1 (stopped right before the broken update)",
			fixture.runner.totalUpdatesProcessed)
	}
}

func TestRunnerMelanjutkanDariStateTersimpan(t *testing.T) {
	updates := successVectorUpdates(t)

	first := newRunnerFixture(t, updates[:5], 100, 0)
	if err := first.runner.loadState(); err != nil {
		t.Fatalf("loadState: %v", err)
	}
	if _, err := first.runner.runOnce(context.Background()); err != nil {
		t.Fatalf("first runOnce: %v", err)
	}
	if first.state.stored == nil || first.state.stored.totalUpdatesProcessed != 5 {
		t.Fatalf("first-round state = %+v, want totalUpdatesProcessed=5", first.state.stored)
	}

	second := newRunnerFixture(t, updates, 100, 0)
	second.state.stored = first.state.stored
	if err := second.runner.loadState(); err != nil {
		t.Fatalf("second loadState: %v", err)
	}
	if second.runner.totalUpdatesProcessed != 5 {
		t.Fatalf("second-round starting position = %d, want 5", second.runner.totalUpdatesProcessed)
	}

	processed, err := second.runner.runOnce(context.Background())
	if err != nil {
		t.Fatalf("second runOnce: %v", err)
	}
	if processed != 5 {
		t.Fatalf("processed updates in second round = %d, want 5", processed)
	}
	if second.client.auditStarts[0] != 5 {
		t.Fatalf("Second-round audit starts at %d, want 5", second.client.auditStarts[0])
	}
	if second.runner.totalUpdatesProcessed != 10 {
		t.Fatalf("final position = %d, want 10", second.runner.totalUpdatesProcessed)
	}
	root, err := second.runner.log.rootHash()
	if err != nil {
		t.Fatalf("rootHash: %v", err)
	}
	vectors := loadTestVectors(t)
	expected := vectors.shouldSucceed[len(vectors.shouldSucceed)-1].logRoot
	if string(root) != string(expected) {
		t.Fatalf("root after resume = %x, want %x", root, expected)
	}
}

func TestNewAuditorRunnerMenolakKonfigurasiSalah(t *testing.T) {
	privateKey, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatalf("create key: %v", err)
	}
	publicKey := privateKey.PublicKey()
	config := testPublicConfig(t, publicKey)
	client := &fakeAuditorClient{}

	t.Run("unregistered auditor name", func(t *testing.T) {
		_, err := newAuditorRunner("other-name", privateKey, config, client, &fakeStateStore{},
			auditMaxBatchSize, time.Minute, time.Hour, 1, time.Now, func(string, ...any) {})
		if err == nil {
			t.Fatal("runner was built with an auditor name that is not in the config")
		}
	})

	t.Run("not third-party mode", func(t *testing.T) {
		contactConfig := *config
		contactConfig.Mode = transparency.ContactMonitoring
		_, err := newAuditorRunner(testAuditorName, privateKey, &contactConfig, client, &fakeStateStore{},
			auditMaxBatchSize, time.Minute, time.Hour, 1, time.Now, func(string, ...any) {})
		if err == nil {
			t.Fatal("runner created even though service config is not mode 3")
		}
	})

	t.Run("batch size exceeds upstream limit", func(t *testing.T) {
		_, err := newAuditorRunner(testAuditorName, privateKey, config, client, &fakeStateStore{},
			auditMaxBatchSize+1, time.Minute, time.Hour, 1, time.Now, func(string, ...any) {})
		if err == nil {
			t.Fatal("runner accepted batch size above the upstream limit (1000)")
		}
	})
}

func TestRunnerOnceMengirimSatuTreeHeadDiAkhir(t *testing.T) {
	updates := successVectorUpdates(t)
	fixture := newRunnerFixture(t, updates, 1_000_000, time.Hour)
	if err := fixture.runner.loadState(); err != nil {
		t.Fatalf("loadState: %v", err)
	}

	processed, err := fixture.runner.runOnceForceHead(context.Background())
	if err != nil {
		t.Fatalf("runOnceForceHead: %v", err)
	}
	if processed != len(updates) {
		t.Fatalf("processed updates = %d, want %d", processed, len(updates))
	}
	if len(fixture.client.heads) != 1 {
		t.Fatalf("tree head sent %d times, want exactly 1", len(fixture.client.heads))
	}
	if got := fixture.client.heads[0].GetTreeSize(); got != uint64(len(updates)) {
		t.Fatalf("tree size = %d, want %d (the whole verified tree)", got, len(updates))
	}
	if fixture.state.storeCalls != 1 {
		t.Fatalf("state saved %d times, want 1", fixture.state.storeCalls)
	}
}

func TestRunnerMemintaBatchSejakPosisiTerakhir(t *testing.T) {
	updates := successVectorUpdates(t)
	fixture := newRunnerFixtureWithBatch(t, updates, 4, 4, 0)
	if err := fixture.runner.loadState(); err != nil {
		t.Fatalf("loadState: %v", err)
	}
	if _, err := fixture.runner.runOnce(context.Background()); err != nil {
		t.Fatalf("runOnce: %v", err)
	}
	want := []uint64{0, 4, 8}
	if len(fixture.client.auditStarts) != len(want) {
		t.Fatalf("Audit called %d times (%v), want %v", len(fixture.client.auditStarts), fixture.client.auditStarts, want)
	}
	for index, start := range want {
		if fixture.client.auditStarts[index] != start {
			t.Fatalf("Audit #%d starts at %d, want %d", index, fixture.client.auditStarts[index], start)
		}
	}
}
