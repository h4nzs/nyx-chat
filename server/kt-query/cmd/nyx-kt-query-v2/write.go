// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"context"
	"errors"
	"log"
	"strconv"
	"sync"
	"time"

	"github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
	"github.com/signalapp/keytransparency/cmd/kt-server/pb"
	commonerrors "github.com/signalapp/keytransparency/common-errors"
	"github.com/signalapp/keytransparency/db"
	tr "github.com/signalapp/keytransparency/tree"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type updateService struct {
	pb.UnimplementedKeyTransparencyTestServiceServer

	cfg   *transparency.PrivateConfig
	store db.TransparencyStore
	mu    *sync.Mutex
}

func (s *updateService) Update(ctx context.Context, req *tpb.UpdateRequest) (*tpb.UpdateResponse, error) {
	if req == nil || len(req.SearchKey) == 0 {
		queryMetrics.write(writeResultInvalid)
		return nil, status.Error(codes.InvalidArgument, "search key wajib ada")
	}
	if req.Consistency == nil {
		queryMetrics.write(writeResultInvalid)
		return nil, status.Error(codes.InvalidArgument, "consistency wajib ada")
	}
	if err := ctx.Err(); err != nil {
		queryMetrics.write(writeResultCancelled)
		return nil, status.Error(codes.DeadlineExceeded, err.Error())
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	tree, err := transparency.NewTree(s.cfg, s.store)
	if err != nil {
		queryMetrics.write(writeResultError)
		return nil, status.Error(codes.Unavailable, err.Error())
	}

	response, err := tree.UpdateSimple(req)
	if err != nil {
		if errors.Is(err, tr.ErrDuplicateUpdate) {
			queryMetrics.write(writeResultDuplicate)
			return nil, nil
		}
		var invalidArgument *commonerrors.ErrInvalidArgument
		if errors.As(err, &invalidArgument) {
			queryMetrics.write(writeResultInvalid)
			return nil, status.Error(codes.InvalidArgument, err.Error())
		}
		queryMetrics.write(writeResultError)
		log.Printf("[kt-query-v2] update gagal: %v", err)
		return nil, status.Error(codes.Internal, err.Error())
	}

	queryMetrics.write(writeResultOK)
	if head := tree.GetTransparencyTreeHead(); head != nil {
		queryMetrics.setTreeSize(head.TreeSize)
	}

	if !req.ReturnUpdateResponse {
		return nil, nil
	}
	return response, nil
}

func (s *updateService) distinguishedTimestamp() (time.Time, bool) {
	tree, err := transparency.NewTree(s.cfg, s.store)
	if err != nil {
		return time.Time{}, false
	}
	response, err := tree.Search(&tpb.TreeSearchRequest{
		SearchKey:   []byte(DistinguishedSearchKey),
		Consistency: &tpb.Consistency{},
	})
	if err != nil {
		return time.Time{}, false
	}
	seconds, err := strconv.ParseInt(string(response.Value.Value), 10, 64)
	if err != nil {
		return time.Time{}, false
	}
	return time.Unix(seconds, 0), true
}

func (s *updateService) updateDistinguished(ctx context.Context) error {
	now := time.Now()
	_, err := s.Update(ctx, &tpb.UpdateRequest{
		SearchKey:   []byte(DistinguishedSearchKey),
		Value:       []byte(strconv.FormatInt(now.Unix(), 10)),
		Consistency: &tpb.Consistency{},
	})
	if err != nil {
		return err
	}
	queryMetrics.setDistinguishedTimestamp(now)
	return nil
}

func (s *updateService) nextDistinguishedDelay(interval time.Duration) time.Duration {
	timestamp, ok := s.distinguishedTimestamp()
	if !ok {
		return 0
	}
	elapsed := time.Since(timestamp)
	if elapsed >= interval {
		return 0
	}
	return interval - elapsed
}

func (s *updateService) runDistinguished(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		log.Printf("[kt-query-v2] kunci distinguished nonaktif (interval %s)", interval)
		return
	}
	timer := time.NewTimer(s.nextDistinguishedDelay(interval))
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if err := s.updateDistinguished(ctx); err != nil {
				log.Printf("[kt-query-v2] gagal memperbarui kunci distinguished: %v", err)
			}
			timer.Reset(interval)
		}
	}
}
