// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
	"github.com/signalapp/keytransparency/cmd/kt-server/pb"
	"github.com/signalapp/keytransparency/db"
	tr "github.com/signalapp/keytransparency/tree"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"

	"google.golang.org/protobuf/proto"
)

const PrefixSearchKeyUsernameHash = 0x75

const DistinguishedSearchKey = "distinguished"

const (
	usernameHashBytes      = 32
	maxMonitorKeys         = 64
	maxMonitorRequestBytes = 1 << 20
)

type treeSource interface {
	Tree() (*transparency.Tree, error)
	Public() *transparency.PublicConfig
	Close() error
}

type storeTreeSource struct {
	cfg   *transparency.PrivateConfig
	store db.TransparencyStore
}

func (s *storeTreeSource) Tree() (*transparency.Tree, error) {
	tree, err := transparency.NewTree(s.cfg, s.store)
	if err != nil {
		return nil, fmt.Errorf("bangun pohon: %w", err)
	}
	return tree, nil
}

func (s *storeTreeSource) Public() *transparency.PublicConfig { return s.cfg.Public() }

func (s *storeTreeSource) Close() error { return nil }

type queryServer struct {
	source treeSource
}

func (qs *queryServer) routes() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/healthz", observeRead(readOpHealth, http.HandlerFunc(qs.handleHealth)))
	mux.Handle("/head", observeRead(readOpHead, http.HandlerFunc(qs.handleHead)))
	mux.Handle("/config", observeRead(readOpConfig, http.HandlerFunc(qs.handleConfig)))
	mux.Handle("/search", observeRead(readOpSearch, http.HandlerFunc(qs.handleSearch)))
	mux.Handle("/distinguished", observeRead(readOpDistinguished, http.HandlerFunc(qs.handleDistinguished)))
	mux.Handle("/monitor", observeRead(readOpMonitor, http.HandlerFunc(qs.handleMonitor)))
	return mux
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *statusRecorder) Write(payload []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(payload)
}

func observeRead(op string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		recorder := &statusRecorder{ResponseWriter: w}
		next.ServeHTTP(recorder, r)

		status := recorder.status
		if status == 0 {
			status = http.StatusOK
		}
		result := readResultOK
		switch {
		case status == http.StatusNotFound:
			result = readErrorNotFound
		case status == http.StatusBadRequest || status == http.StatusMethodNotAllowed:
			result = readErrorInvalid
		case status >= 500:
			result = readErrorError
		}
		queryMetrics.read(op, result)
	})
}

func (qs *queryServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET saja")
		return
	}
	tree, err := qs.source.Tree()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", err.Error())
		return
	}
	head := tree.GetTransparencyTreeHead()
	if head == nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", "tree head hilang")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"treeSize": head.TreeSize, "timestamp": head.Timestamp})
}

func (qs *queryServer) handleHead(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET saja")
		return
	}
	tree, err := qs.source.Tree()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", err.Error())
		return
	}
	head := tree.GetTransparencyTreeHead()
	if head == nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", "tree head hilang")
		return
	}
	root, err := tree.GetLogTree().GetRoot(head.TreeSize)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"treeSize":  head.TreeSize,
		"timestamp": head.Timestamp,
		"root":      hex.EncodeToString(root),
	})
}

func (qs *queryServer) handleConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET saja")
		return
	}
	public := qs.source.Public()
	auditors := make([]string, 0, len(public.AuditorKeys))
	for _, key := range public.AuditorKeys {
		auditors = append(auditors, hex.EncodeToString(key.Bytes()))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"mode":             int(public.Mode),
		"signatureKey":     hex.EncodeToString(public.SigKey.Bytes()),
		"auditorKeys":      auditors,
		"searchKeyPrefix":  fmt.Sprintf("%02x", PrefixSearchKeyUsernameHash),
		"distinguishedKey": DistinguishedSearchKey,
		"valueFormat":      "nyx-kt-value-v2",
		"abiVersion":       2,
	})
}

func (qs *queryServer) handleSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET saja")
		return
	}
	key, err := searchKeyFromQuery(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return
	}
	consistency, err := consistencyFromQuery(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return
	}
	qs.search(w, key, consistency)
}

func (qs *queryServer) handleDistinguished(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "GET saja")
		return
	}
	consistency, err := consistencyFromQuery(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return
	}
	qs.search(w, []byte(DistinguishedSearchKey), consistency)
}

func (qs *queryServer) search(w http.ResponseWriter, key []byte, consistency *tpb.Consistency) {
	tree, err := qs.source.Tree()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", err.Error())
		return
	}

	response, err := tree.Search(&tpb.TreeSearchRequest{SearchKey: key, Consistency: consistency})
	if err != nil {
		if errors.Is(err, tr.ErrNotFound) {
			writeError(w, http.StatusNotFound, "NOT_FOUND", "search key tidak ada di log")
			return
		}
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return
	}

	fullTreeHead, err := proto.Marshal(response.TreeHead)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "INTERNAL", err.Error())
		return
	}
	condensed, err := proto.Marshal(&pb.CondensedTreeSearchResponse{
		VrfProof: response.VrfProof,
		Search:   response.Search,
		Opening:  response.Opening,
		Value:    response.Value,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "INTERNAL", err.Error())
		return
	}

	out := make([]byte, 0, len(fullTreeHead)+len(condensed)+8)
	out = appendFramed(out, fullTreeHead)
	out = appendFramed(out, condensed)
	writeBinary(w, out)
}

func (qs *queryServer) handleMonitor(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "POST saja")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxMonitorRequestBytes))
	if err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return
	}

	request := &tpb.MonitorRequest{}
	if err := proto.Unmarshal(body, request); err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "monitor request tidak bisa dibaca")
		return
	}
	if len(request.Keys) == 0 {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "monitor request tanpa kunci")
		return
	}
	if len(request.Keys) > maxMonitorKeys {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT",
			fmt.Sprintf("terlalu banyak kunci (%d > %d)", len(request.Keys), maxMonitorKeys))
		return
	}
	if request.Consistency == nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "consistency wajib ada")
		return
	}
	for _, key := range request.Keys {
		if !isAllowedSearchKey(key.GetSearchKey()) {
			writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "search key di luar namespace NYX")
			return
		}
	}

	tree, err := qs.source.Tree()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", err.Error())
		return
	}
	response, err := tree.Monitor(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", err.Error())
		return
	}
	encoded, err := proto.Marshal(response)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "INTERNAL", err.Error())
		return
	}
	writeBinary(w, encoded)
}

func searchKeyFromQuery(r *http.Request) ([]byte, error) {
	query := r.URL.Query()
	rawKey := query.Get("key")
	hash := query.Get("hash")

	switch {
	case rawKey == "" && hash == "":
		return nil, errors.New("wajib salah satu: hash (base64url 32 byte) atau key (base64url)")
	case rawKey != "" && hash != "":
		return nil, errors.New("hash dan key tidak boleh bersamaan")
	}

	if hash != "" {
		decoded, err := decodeBase64Url(hash)
		if err != nil {
			return nil, fmt.Errorf("hash bukan base64url: %w", err)
		}
		if len(decoded) != usernameHashBytes {
			return nil, fmt.Errorf("hash harus %d byte, dapat %d", usernameHashBytes, len(decoded))
		}
		return append([]byte{PrefixSearchKeyUsernameHash}, decoded...), nil
	}

	decoded, err := decodeBase64Url(rawKey)
	if err != nil {
		return nil, fmt.Errorf("key bukan base64url: %w", err)
	}
	if !isAllowedSearchKey(decoded) {
		return nil, errors.New("key di luar namespace NYX")
	}
	return decoded, nil
}

func isAllowedSearchKey(key []byte) bool {
	if string(key) == DistinguishedSearchKey {
		return true
	}
	return len(key) == 1+usernameHashBytes && key[0] == PrefixSearchKeyUsernameHash
}

func consistencyFromQuery(r *http.Request) (*tpb.Consistency, error) {
	consistency := &tpb.Consistency{}
	last, err := parseTreeSize(r.URL.Query().Get("last"))
	if err != nil {
		return nil, err
	}
	distinguished, err := parseTreeSize(r.URL.Query().Get("distinguished"))
	if err != nil {
		return nil, err
	}
	consistency.Last = last
	consistency.Distinguished = distinguished
	return consistency, nil
}

func parseTreeSize(value string) (*uint64, error) {
	if value == "" {
		return nil, nil
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		return nil, fmt.Errorf("ukuran pohon bukan angka: %w", err)
	}
	if parsed == 0 {
		return nil, nil
	}
	return &parsed, nil
}

func decodeBase64Url(value string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
}

func appendFramed(dst []byte, payload []byte) []byte {
	var length [4]byte
	binary.BigEndian.PutUint32(length[:], uint32(len(payload)))
	dst = append(dst, length[:]...)
	return append(dst, payload...)
}

func writeBinary(w http.ResponseWriter, payload []byte) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(payload)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, code string, message string) {
	writeJSON(w, status, map[string]string{"error": code, "message": message})
}
