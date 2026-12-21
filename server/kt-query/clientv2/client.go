// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//
// Ported for NYX KT v2 (see NOTICE §3): HTTP reads from nyx-kt-query-v2's
// /config, /search and /distinguished framing, monitor requests, and gRPC
// test-update/auditor helpers. The wire format and command surface follow
// upstream cmd/kt-client where the NYX v2 API allows it.

package clientv2

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/h4nzs/nyx-chat/server/kt-query/v2/transparency"
	"github.com/signalapp/keytransparency/cmd/kt-server/pb"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"
	"google.golang.org/protobuf/proto"
)

const (
	UsernameHashPrefix = byte(0x75)
	DistinguishedKey   = "distinguished"
)

type Config struct {
	Mode             int      `json:"mode"`
	SignatureKey     string   `json:"signatureKey"`
	AuditorKeys      []string `json:"auditorKeys"`
	SearchKeyPrefix  string   `json:"searchKeyPrefix"`
	DistinguishedKey string   `json:"distinguishedKey"`
	ValueFormat      string   `json:"valueFormat"`
	ABIVersion       int      `json:"abiVersion"`
}

// FetchConfig reads the read service's public config and rejects non-v2 logs.
func FetchConfig(ctx context.Context, client *http.Client, baseURL string) (*Config, error) {
	url := strings.TrimRight(baseURL, "/") + "/config"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("GET /config: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("GET /config: read body: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /config: status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var cfg Config
	if err := json.Unmarshal(body, &cfg); err != nil {
		return nil, fmt.Errorf("GET /config: parse JSON: %w", err)
	}
	if cfg.ABIVersion != 2 || cfg.ValueFormat != "nyx-kt-value-v2" {
		return nil, fmt.Errorf("service is not a KT v2 log (abiVersion=%d valueFormat=%q)", cfg.ABIVersion, cfg.ValueFormat)
	}
	return &cfg, nil
}

// UsernameHashKey returns the NYX v2 search key for a 32-byte username hash.
func UsernameHashKey(usernameHash []byte) ([]byte, error) {
	if len(usernameHash) != 32 {
		return nil, fmt.Errorf("username hash must be 32 bytes, got %d", len(usernameHash))
	}
	key := make([]byte, 1+len(usernameHash))
	key[0] = UsernameHashPrefix
	copy(key[1:], usernameHash)
	return key, nil
}

// DecodeBase64URL decodes an unpadded or padded base64url value.
func DecodeBase64URL(value string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
}

func getRaw(ctx context.Context, client *http.Client, endpoint string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: status %d: %s", endpoint, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return body, nil
}

// GetSearchRaw fetches /search for a raw NYX search key (or /distinguished for
// the distinguished key) and returns the raw framed response bytes.
func GetSearchRaw(ctx context.Context, client *http.Client, baseURL string, searchKey []byte, last *uint64) ([]byte, error) {
	base := strings.TrimRight(baseURL, "/")
	query := url.Values{}
	if last != nil && *last > 0 {
		query.Set("last", strconv.FormatUint(*last, 10))
	}
	var endpoint string
	if bytes.Equal(searchKey, []byte(DistinguishedKey)) {
		endpoint = base + "/distinguished"
	} else {
		endpoint = base + "/search"
		if len(searchKey) == 1+32 && searchKey[0] == UsernameHashPrefix {
			query.Set("hash", base64.RawURLEncoding.EncodeToString(searchKey[1:]))
		} else {
			query.Set("key", base64.RawURLEncoding.EncodeToString(searchKey))
		}
	}
	if encoded := query.Encode(); encoded != "" {
		endpoint += "?" + encoded
	}
	return getRaw(ctx, client, endpoint)
}

// SplitFramed splits the length-prefixed FullTreeHead and condensed response.
func SplitFramed(body []byte) (fullTreeHead, condensed []byte, err error) {
	offset := 0
	next := func() ([]byte, error) {
		if offset+4 > len(body) {
			return nil, fmt.Errorf("frame truncated at offset %d", offset)
		}
		length := int(binary.BigEndian.Uint32(body[offset : offset+4]))
		offset += 4
		if length < 0 || offset+length > len(body) {
			return nil, fmt.Errorf("payload truncated at offset %d (len=%d)", offset, length)
		}
		payload := body[offset : offset+length]
		offset += length
		return payload, nil
	}
	head, err := next()
	if err != nil {
		return nil, nil, err
	}
	cond, err := next()
	if err != nil {
		return nil, nil, err
	}
	if offset != len(body) {
		return nil, nil, fmt.Errorf("unexpected trailing bytes after frames: %d", len(body)-offset)
	}
	return head, cond, nil
}

// DecodeSearch turns the raw framed response into a TreeSearchResponse.
func DecodeSearch(body []byte) (*tpb.TreeSearchResponse, error) {
	headRaw, condensedRaw, err := SplitFramed(body)
	if err != nil {
		return nil, err
	}
	fullTreeHead := &tpb.FullTreeHead{}
	if err := proto.Unmarshal(headRaw, fullTreeHead); err != nil {
		return nil, fmt.Errorf("decode full tree head: %w", err)
	}
	condensed := &pb.CondensedTreeSearchResponse{}
	if err := proto.Unmarshal(condensedRaw, condensed); err != nil {
		return nil, fmt.Errorf("decode condensed search response: %w", err)
	}
	return &tpb.TreeSearchResponse{
		TreeHead: fullTreeHead,
		VrfProof: condensed.GetVrfProof(),
		Search:   condensed.GetSearch(),
		Opening:  condensed.GetOpening(),
		Value:    condensed.GetValue(),
	}, nil
}

// MonitorRequest constructs the v2 MonitorRequest for a searched key. The
// commitment index is SHA-256(IndexDomain || search_key), as in NYX KT v2.
func MonitorRequest(searchKey []byte, response *tpb.TreeSearchResponse, last *uint64) (*tpb.MonitorRequest, error) {
	if response == nil || response.Search == nil {
		return nil, errors.New("search response has no proof")
	}
	index := transparency.Index(searchKey)
	key := &tpb.MonitorKey{
		SearchKey:       append([]byte(nil), searchKey...),
		EntryPosition:   response.Search.Pos,
		CommitmentIndex: index[:],
	}
	consistency := &tpb.Consistency{}
	if last != nil && *last > 0 {
		lastCopy := *last
		consistency.Last = &lastCopy
	}
	return &tpb.MonitorRequest{Keys: []*tpb.MonitorKey{key}, Consistency: consistency}, nil
}

// PostMonitor calls POST /monitor with a protobuf MonitorRequest.
func PostMonitor(ctx context.Context, client *http.Client, baseURL string, request *tpb.MonitorRequest) (*tpb.MonitorResponse, error) {
	body, err := proto.Marshal(request)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/monitor"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("POST /monitor: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("POST /monitor: read body: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("POST /monitor: status %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	out := &tpb.MonitorResponse{}
	if err := proto.Unmarshal(raw, out); err != nil {
		return nil, fmt.Errorf("POST /monitor: decode response: %w", err)
	}
	return out, nil
}

// FixtureConfig is the JSON sidecar read by web/src/lib/__tests__/keyTransparencyV2.test.ts.
type FixtureConfig struct {
	Mode         int      `json:"mode"`
	SignatureKey string   `json:"signatureKey"`
	AuditorKeys  []string `json:"auditorKeys"`
	SearchKey    string   `json:"searchKey"`
	Value        string   `json:"value"`
	TreeSize     uint64   `json:"treeSize"`
	VerifyNowMs  int64    `json:"verifyNowMs"`
}

// WriteFixture saves a raw framed search response and its WASM fixture metadata.
func WriteFixture(ctx context.Context, client *http.Client, baseURL, prefix string, searchKey []byte, response *tpb.TreeSearchResponse, raw []byte) error {
	cfg, err := FetchConfig(ctx, client, baseURL)
	if err != nil {
		return err
	}
	auditorKeys := cfg.AuditorKeys
	if auditorKeys == nil {
		auditorKeys = []string{}
	}
	payload := FixtureConfig{
		Mode:         cfg.Mode,
		SignatureKey: cfg.SignatureKey,
		AuditorKeys:  auditorKeys,
		SearchKey:    hex.EncodeToString(searchKey),
		Value:        hex.EncodeToString(response.GetValue().GetValue()),
		TreeSize:     response.GetTreeHead().GetTreeHead().GetTreeSize(),
		VerifyNowMs:  time.Now().UnixMilli(),
	}
	fixtureJSON, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	fixtureJSON = append(fixtureJSON, '\n')
	if dir := filepath.Dir(prefix); dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	if err := os.WriteFile(prefix+".bin", raw, 0o644); err != nil {
		return err
	}
	return os.WriteFile(prefix+".bin.json", fixtureJSON, 0o644)
}
