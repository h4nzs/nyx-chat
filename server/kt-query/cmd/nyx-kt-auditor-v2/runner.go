// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// State is saved only after SetAuditorHead succeeds, so an unsigned head never advances the auditor.

package main

import (
	"context"
	"crypto/mldsa"
	"errors"
	"fmt"
	"time"

	"github.com/signalapp/keytransparency/cmd/kt-server/pb"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"

	transparency "github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
)

const auditMaxBatchSize = 1000

type auditorRunner struct {
	name       string
	privateKey *mldsa.PrivateKey
	config     *transparency.PublicConfig
	client     pb.KeyTransparencyAuditorServiceClient
	state      stateStore

	batchSize         uint64
	interval          time.Duration
	signatureInterval time.Duration
	signaturePageSize uint64

	now  func() time.Time
	logf func(format string, args ...any)

	metrics *auditorMetrics

	prefix                condensedPrefixTree
	log                   condensedLogTree
	totalUpdatesProcessed uint64
	lastHeadSent          time.Time
	updatesSinceHead      uint64
}

func newAuditorRunner(
	name string,
	privateKey *mldsa.PrivateKey,
	config *transparency.PublicConfig,
	client pb.KeyTransparencyAuditorServiceClient,
	state stateStore,
	batchSize uint64,
	interval time.Duration,
	signatureInterval time.Duration,
	signaturePageSize uint64,
	now func() time.Time,
	logf func(format string, args ...any),
) (*auditorRunner, error) {
	if name == "" {
		return nil, errors.New("auditor name is required")
	}
	if batchSize == 0 || batchSize > auditMaxBatchSize {
		return nil, fmt.Errorf("batch size must be 1..%d, got %d", auditMaxBatchSize, batchSize)
	}
	if config == nil || config.Mode != transparency.ThirdPartyAuditing {
		return nil, errors.New("service config is not ThirdPartyAuditing (3) — the auditor cannot send a tree head")
	}
	if config.AuditorKeys[name] == nil {
		return nil, fmt.Errorf("auditor public key %q is not in the service config", name)
	}
	if interval <= 0 {
		return nil, errors.New("audit interval must be greater than 0")
	}

	runner := &auditorRunner{
		name:              name,
		privateKey:        privateKey,
		config:            config,
		client:            client,
		state:             state,
		batchSize:         batchSize,
		interval:          interval,
		signatureInterval: signatureInterval,
		signaturePageSize: signaturePageSize,
		now:               now,
		logf:              logf,
		metrics:           newAuditorMetrics(),
		lastHeadSent:      now(),
	}
	runner.metrics.markStarted(now())
	return runner, nil
}

func (a *auditorRunner) loadState() error {
	stored, err := a.state.load()
	if err != nil {
		return err
	}
	if stored == nil {
		a.logf("state: no saved state yet — starting from an empty tree")
		return nil
	}

	tree, err := newCondensedLogTree(stored.logTreeNodes, stored.totalUpdatesProcessed)
	if err != nil {
		return fmt.Errorf("stored state is inconsistent: %w", err)
	}
	a.log = *tree
	a.prefix = condensedPrefixTree{rootHash: stored.prefixTreeRootHash}
	a.totalUpdatesProcessed = stored.totalUpdatesProcessed
	a.metrics.set(metricTreeSize, nil, float64(a.totalUpdatesProcessed))
	a.logf("state: restored treeSize=%d rootPrefix=%x nodes=%d",
		a.totalUpdatesProcessed, stored.prefixTreeRootHash, len(a.log.nodes))
	return nil
}

func (a *auditorRunner) runOnce(ctx context.Context) (int, error) {
	return a.runOnceWith(ctx, false)
}

func (a *auditorRunner) runOnceForceHead(ctx context.Context) (int, error) {
	return a.runOnceWith(ctx, true)
}

func (a *auditorRunner) runOnceWith(ctx context.Context, forceHead bool) (int, error) {
	processed := 0

	for {
		response, err := a.client.Audit(ctx, &pb.AuditRequest{
			Start: a.totalUpdatesProcessed,
			Limit: a.batchSize,
		})
		if err != nil {
			return processed, fmt.Errorf("Audit(start=%d): %w", a.totalUpdatesProcessed, err)
		}

		updates := response.GetUpdates()
		for _, raw := range updates {
			if err := a.applyUpdate(raw); err != nil {
				return processed, err
			}
			processed++
			if forceHead {
				continue
			}
			if err := a.maybeSendHead(ctx); err != nil {
				return processed, err
			}
		}

		if !response.GetMore() {
			break
		}
		if len(updates) == 0 {
			return processed, errors.New("log service answered more=true with zero updates")
		}
	}

	if forceHead {
		return processed, a.sendHead(ctx)
	}

	if err := a.maybeSendHead(ctx); err != nil {
		return processed, err
	}
	return processed, nil
}

func (a *auditorRunner) applyUpdate(raw *tpb.AuditorUpdate) error {
	update, err := auditorUpdateFromProto(raw)
	if err != nil {
		return err
	}

	position := a.totalUpdatesProcessed
	if err := a.prefix.apply(update, position); err != nil {
		return fmt.Errorf("update ke-%d (%s): %w", position, update, err)
	}
	if len(a.prefix.rootHash) != 32 {
		return fmt.Errorf("update %d: prefix tree root is not 32 bytes after verification", position)
	}
	if err := a.log.addLeafNode(update.commitment, a.prefix.rootHash, position); err != nil {
		return fmt.Errorf("update ke-%d: %w", position, err)
	}

	a.totalUpdatesProcessed++
	a.updatesSinceHead++
	a.metrics.inc(metricUpdatesVerifiedTotal, nil)
	a.metrics.set(metricTreeSize, nil, float64(a.totalUpdatesProcessed))
	return nil
}

func (a *auditorRunner) maybeSendHead(ctx context.Context) error {
	if a.now().Before(a.lastHeadSent.Add(a.signatureInterval)) && a.updatesSinceHead < a.signaturePageSize {
		return nil
	}
	return a.sendHead(ctx)
}

func (a *auditorRunner) sendHead(ctx context.Context) error {
	if a.totalUpdatesProcessed == 0 {
		a.logf("cannot send the tree head yet: no verified update")
		return nil
	}

	root, err := a.log.rootHash()
	if err != nil {
		return err
	}

	head, raw, err := transparency.SignNewAuditorHead(a.privateKey, a.config, a.totalUpdatesProcessed, root, a.name)
	if err != nil {
		return fmt.Errorf("tandatangani tree head: %w", err)
	}

	if _, err := a.client.SetAuditorHead(ctx, &tpb.AuditorTreeHead{
		TreeSize:  head.TreeSize,
		Timestamp: head.Timestamp,
		Signature: head.Signature,
	}); err != nil {
		a.metrics.recordHeadSent(a.now(), resultError, 0)
		return fmt.Errorf("SetAuditorHead(treeSize=%d): %w", head.TreeSize, err)
	}
	a.metrics.recordHeadSent(a.now(), resultOK, head.TreeSize)

	if err := a.state.store(&auditorState{
		totalUpdatesProcessed: a.totalUpdatesProcessed,
		prefixTreeRootHash:    a.prefix.rootHash,
		logTreeNodes:          a.log.nodes,
	}); err != nil {
		return fmt.Errorf("save state after tree head accepted: %w", err)
	}

	a.lastHeadSent = a.now()
	a.updatesSinceHead = 0
	a.logf("tree head SENT treeSize=%d timestamp=%d root=%s (tbs length=%d)",
		head.TreeSize, head.Timestamp, shortHex(root), len(raw))
	return nil
}

func (a *auditorRunner) run(ctx context.Context) error {
	if err := a.loadState(); err != nil {
		return err
	}
	a.logf("auditor %q active — initial treeSize=%d batch=%d interval=%s sign-cadence=%s",
		a.name, a.totalUpdatesProcessed, a.batchSize, a.interval, a.signatureInterval)

	for {
		processed, err := a.runOnce(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			result := resultError
			if errors.Is(err, errInvalidProof) {
				result = resultInconsistent
				a.logf("INCONSISTENT — tree head not sent: %v", err)
			} else {
				a.logf("audit round failed (tree head not sent): %v", err)
			}
			a.metrics.recordRound(a.now(), result)
		} else {
			a.metrics.recordRound(a.now(), resultOK)
			if processed > 0 {
				a.logf("audit round complete: %d updates verified, treeSize=%d", processed, a.totalUpdatesProcessed)
			}
		}

		timer := time.NewTimer(a.interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			a.logf("auditor stopped (signal)")
			return nil
		case <-timer.C:
		}
	}
}

func shortHex(value []byte) string {
	const limit = 12
	if len(value) <= limit {
		return fmt.Sprintf("%x", value)
	}
	return fmt.Sprintf("%x…", value[:limit])
}
