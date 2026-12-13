// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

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
		return nil, errors.New("nama auditor wajib diisi")
	}
	if batchSize == 0 || batchSize > auditMaxBatchSize {
		return nil, fmt.Errorf("batch size harus 1..%d, dapat %d", auditMaxBatchSize, batchSize)
	}
	if config == nil || config.Mode != transparency.ThirdPartyAuditing {
		return nil, errors.New("config layanan bukan mode ThirdPartyAuditing (3) — auditor tidak akan bisa mengirim tree head")
	}
	if config.AuditorKeys[name] == nil {
		return nil, fmt.Errorf("kunci publik auditor %q tidak ada di config layanan", name)
	}
	if interval <= 0 {
		return nil, errors.New("interval audit harus lebih besar dari 0")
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
		a.logf("state: belum ada state tersimpan — mulai dari pohon kosong")
		return nil
	}

	tree, err := newCondensedLogTree(stored.logTreeNodes, stored.totalUpdatesProcessed)
	if err != nil {
		return fmt.Errorf("state tersimpan tidak konsisten: %w", err)
	}
	a.log = *tree
	a.prefix = condensedPrefixTree{rootHash: stored.prefixTreeRootHash}
	a.totalUpdatesProcessed = stored.totalUpdatesProcessed
	a.metrics.set(metricTreeSize, nil, float64(a.totalUpdatesProcessed))
	a.logf("state: dipulihkan treeSize=%d rootPrefix=%x simpul=%d",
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
			return processed, errors.New("layanan log menjawab more=true tanpa satu pun update")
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
		return fmt.Errorf("update ke-%d: root prefix tree tidak 32 byte setelah verifikasi", position)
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
		a.logf("tree head belum bisa dikirim: belum ada update terverifikasi")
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
		return fmt.Errorf("simpan state setelah tree head diterima: %w", err)
	}

	a.lastHeadSent = a.now()
	a.updatesSinceHead = 0
	a.logf("tree head DIKIRIM treeSize=%d timestamp=%d root=%s (panjang tbs=%d)",
		head.TreeSize, head.Timestamp, shortHex(root), len(raw))
	return nil
}

func (a *auditorRunner) run(ctx context.Context) error {
	if err := a.loadState(); err != nil {
		return err
	}
	a.logf("auditor %q aktif — treeSize awal=%d batch=%d interval=%s irama-tanda-tangan=%s",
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
				a.logf("TIDAK KONSISTEN — tree head tidak dikirim: %v", err)
			} else {
				a.logf("putaran audit gagal (tree head tidak dikirim): %v", err)
			}
			a.metrics.recordRound(a.now(), result)
		} else {
			a.metrics.recordRound(a.now(), resultOK)
			if processed > 0 {
				a.logf("putaran audit selesai: %d update diverifikasi, treeSize=%d", processed, a.totalUpdatesProcessed)
			}
		}

		timer := time.NewTimer(a.interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			a.logf("auditor berhenti (sinyal)")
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
