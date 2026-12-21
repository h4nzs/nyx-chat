// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//
// Ported for NYX KT v2 (see NOTICE §3). Command nyx-kt-client-v2 keeps the
// upstream cmd/kt-client operations (search, distinguished, monitor, update,
// audit, tree-size) on the NYX v2 HTTP/gRPC APIs, and can save a framed search
// response plus fixture JSON for the WASM verifier tests.
package main

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/h4nzs/nyx-chat/server/kt-query/clientv2"
	"github.com/signalapp/keytransparency/cmd/kt-server/pb"
	tpb "github.com/signalapp/keytransparency/tree/transparency/pb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/types/known/emptypb"
)

var (
	queryAddr     = flag.String("query-addr", "http://127.0.0.1:8089", "Base URL of the read-only HTTP service (v2 /config, /search, /distinguished, /monitor).")
	ktAddr        = flag.String("kt-addr", "127.0.0.1:8087", "Address of the auditor gRPC service.")
	testAddr      = flag.String("test-addr", "127.0.0.1:8088", "Address of the test-update gRPC service.")
	auditorName   = flag.String("auditor-name", "", "Auditor name sent as x-nyx-auditor-name metadata.")
	usernameHash  = flag.String("username-hash", "", "Base64url encoded username hash (32 bytes).")
	last          = flag.Int64("last", -1, "(Optional) Tree size when last observed, or -1 for none.")
	fixturePrefix = flag.String("fixture", "", "(Optional) Save the raw framed response to <prefix>.bin and fixture JSON to <prefix>.bin.json.")
	valueHex      = flag.String("value", "", "(Optional) Hex-encoded value for update; defaults to a synthetic v2 value.")
	numSamples    = flag.Int("num-samples", 5, "Number of samples for *-timing commands.")
	sampleSize    = flag.Int("sample-size", 100, "Number of requests per sample for *-timing commands.")
)

func checkErr(what string, err error) {
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s: %v\n", what, err)
		os.Exit(1)
	}
}

func lastPtr() *uint64 {
	if *last == -1 {
		return nil
	}
	if *last < 0 {
		log.Fatal("Flag value may not be less than -1.")
	}
	v := uint64(*last)
	return &v
}

func usage() {
	fmt.Fprintln(os.Stderr, `nyx-kt-client-v2 — NYX KT v2 client ported from upstream cmd/kt-client

Usage:
  nyx-kt-client-v2 [flags] <operation> [args]

Operations:
  search [base64url-username-hash]   Search a username hash (or pass -username-hash).
  distinguished                      Search the distinguished key.
  monitor [base64url-username-hash]  Search then POST /monitor for that key.
  update hash <base64url-hash>       Update a username hash (value from -value or synthetic v2 value).
  update distinguished [value]       Update the distinguished key.
  audit <start> <limit>              Fetch auditor updates (gRPC).
  tree-size                          Query the auditor tree size (gRPC).
  search-timing [hash]               Measure search latency.
  monitor-timing [hash]              Measure monitor latency.

The read operations accept -fixture <prefix> to save <prefix>.bin + <prefix>.bin.json.`)
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC | log.Lshortfile)
	flag.Usage = usage
	flag.Parse()

	httpClient := &http.Client{Timeout: 30 * time.Second}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	switch flag.Arg(0) {
	case "search":
		handleSearch(ctx, httpClient, false)
	case "distinguished":
		handleSearch(ctx, httpClient, true)
	case "monitor":
		handleMonitor(ctx, httpClient)
	case "update":
		handleUpdate(ctx)
	case "audit":
		handleAudit(ctx)
	case "tree-size":
		handleTreeSize(ctx)
	case "search-timing":
		handleTiming(ctx, httpClient, false)
	case "monitor-timing":
		handleTiming(ctx, httpClient, true)
	default:
		usage()
		os.Exit(2)
	}
}

func parseHashArgument() []byte {
	raw := *usernameHash
	if raw == "" {
		raw = flag.Arg(1)
	}
	if raw == "" {
		log.Fatal("No username hash given. Use -username-hash <base64url> or pass it as the first argument.")
	}
	hash, err := clientv2.DecodeBase64URL(raw)
	checkErr("decoding base64url username hash", err)
	if len(hash) != 32 {
		log.Fatalf("username hash is %d bytes, want 32", len(hash))
	}
	return hash
}

func searchKeyFor(args []byte, distinguished bool) []byte {
	if distinguished {
		return []byte(clientv2.DistinguishedKey)
	}
	key, err := clientv2.UsernameHashKey(args)
	checkErr("building username hash key", err)
	return key
}

func handleSearch(ctx context.Context, httpClient *http.Client, distinguished bool) {
	var key []byte
	if distinguished {
		key = searchKeyFor(nil, true)
	} else {
		key = searchKeyFor(parseHashArgument(), false)
	}

	raw, err := clientv2.GetSearchRaw(ctx, httpClient, *queryAddr, key, lastPtr())
	checkErr("search request", err)
	res, err := clientv2.DecodeSearch(raw)
	checkErr("decode search response", err)

	printFullTreeHead(res.TreeHead)
	fmt.Println("Search response:")
	printSearchProof(res.Search)
	fmt.Printf("Opening: %x\n", res.Opening)
	fmt.Printf("Value: %s\n\n", base64.StdEncoding.EncodeToString(res.Value.GetValue()))

	if *fixturePrefix != "" {
		writeFixture(ctx, httpClient, *fixturePrefix, key, res, raw)
	}
	fmt.Println("Verification skipped; the WASM verifier checks saved fixtures (use -fixture).")
}

func handleMonitor(ctx context.Context, httpClient *http.Client) {
	hash := parseHashArgument()
	key := searchKeyFor(hash, false)
	raw, err := clientv2.GetSearchRaw(ctx, httpClient, *queryAddr, key, lastPtr())
	checkErr("search request before monitor", err)
	res, err := clientv2.DecodeSearch(raw)
	checkErr("decode search response", err)
	fmt.Println("Search request: OK")

	req, err := clientv2.MonitorRequest(key, res, lastPtr())
	checkErr("build monitor request", err)
	monitorRes, err := clientv2.PostMonitor(ctx, httpClient, *queryAddr, req)
	checkErr("monitor request", err)

	printFullTreeHead(monitorRes.TreeHead)
	for i, proof := range monitorRes.Proofs {
		fmt.Printf("Monitor proof %d:\n", i)
		fmt.Println("Steps: ")
		for _, step := range proof.Steps {
			fmt.Printf("  - counter=%v commitment=%x\n", step.GetPrefix().GetCounter(), step.Commitment)
		}
	}
	fmt.Printf("Inclusion proof: %d entries\n", len(monitorRes.Inclusion))
	fmt.Println("Verification skipped for the monitor response.")
}

func decodeHexOrDie(raw string) []byte {
	out, err := hex.DecodeString(raw)
	checkErr("decoding hex value", err)
	return out
}

func handleUpdate(ctx context.Context) {
	kind := flag.Arg(1)
	if kind == "" {
		log.Fatal("No update kind given. Usage: nyx-kt-client-v2 update hash <base64url-hash> | update distinguished [value]")
	}
	var key, value []byte
	switch kind {
	case "hash", "username-hash":
		rawHash := flag.Arg(2)
		if rawHash == "" {
			log.Fatal("No username hash given. Usage: nyx-kt-client-v2 update hash <base64url-hash>")
		}
		hash, err := clientv2.DecodeBase64URL(rawHash)
		checkErr("decoding base64url username hash", err)
		key, err = clientv2.UsernameHashKey(hash)
		checkErr("building username hash key", err)
		if *valueHex != "" {
			value = decodeHexOrDie(*valueHex)
		} else if flag.Arg(3) != "" {
			value = decodeHexOrDie(flag.Arg(3))
		} else {
			value = syntheticValue(hash)
		}
	case "distinguished":
		key = []byte(clientv2.DistinguishedKey)
		if flag.Arg(2) != "" {
			value = []byte(flag.Arg(2))
		} else {
			value = []byte(fmt.Sprintf("%d", time.Now().Unix()))
		}
	default:
		log.Fatalf("Unexpected update kind %q. Allowed: hash, distinguished", kind)
	}

	conn, err := grpc.NewClient(*testAddr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	checkErr("connecting to test-update service", err)
	defer conn.Close()
	client := pb.NewKeyTransparencyTestServiceClient(conn)
	res, err := client.Update(ctx, &tpb.UpdateRequest{
		SearchKey:            key,
		Value:                value,
		Consistency:          &tpb.Consistency{},
		ReturnUpdateResponse: true,
	})
	checkErr("update request", err)
	treeSize := uint64(0)
	if res.GetTreeHead().GetTreeHead() != nil {
		treeSize = res.GetTreeHead().GetTreeHead().GetTreeSize()
	}
	fmt.Printf("OK update key=%x valueBytes=%d treeSize=%d\n", key, len(value), treeSize)
}

func syntheticValue(hash []byte) []byte {
	value := make([]byte, 3238)
	value[0] = 0x02
	value[1] = 0x01
	copy(value[2:34], hash)
	return value
}

func auditorContext() context.Context {
	ctx := context.Background()
	if *auditorName != "" {
		ctx = metadata.AppendToOutgoingContext(ctx, "x-nyx-auditor-name", *auditorName)
	}
	return ctx
}

func handleAudit(ctx context.Context) {
	if flag.Arg(1) == "" || flag.Arg(2) == "" {
		log.Fatal("Usage: nyx-kt-client-v2 audit <start> <limit>")
	}
	start, err := parseUint(flag.Arg(1))
	checkErr("parsing audit start", err)
	limit, err := parseUint(flag.Arg(2))
	checkErr("parsing audit limit", err)

	conn, err := grpc.NewClient(*ktAddr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	checkErr("connecting to auditor service", err)
	defer conn.Close()
	client := pb.NewKeyTransparencyAuditorServiceClient(conn)
	res, err := client.Audit(auditorContext(), &pb.AuditRequest{Start: start, Limit: limit})
	checkErr("audit request", err)

	fmt.Println("Updates:")
	for _, update := range res.Updates {
		fmt.Printf("  - real=%-5v index=%x seed=%x commitment=%x\n",
			update.Real, update.Index, update.Seed, update.Commitment)
	}
	if len(res.Updates) == 0 {
		fmt.Println("  (None)")
	}
	fmt.Println()
	if res.More {
		fmt.Printf("More available, starting at: %v\n", start+limit)
	} else {
		fmt.Println("Reached end of log.")
	}
}

func handleTreeSize(ctx context.Context) {
	conn, err := grpc.NewClient(*ktAddr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	checkErr("connecting to auditor service", err)
	defer conn.Close()
	client := pb.NewKeyTransparencyAuditorServiceClient(conn)
	res, err := client.TreeSize(auditorContext(), &emptypb.Empty{})
	checkErr("tree size request", err)
	fmt.Println("Tree Size: ", res.TreeSize)
}

func handleTiming(ctx context.Context, httpClient *http.Client, monitor bool) {
	key := searchKeyFor(parseHashArgument(), false)
	if *sampleSize <= 0 || *numSamples <= 0 {
		log.Fatal("sample size and number of samples must be greater than 0")
	}
	for round := 0; round < *numSamples; round++ {
		var total, min, max time.Duration
		min = time.Hour
		for i := 0; i < *sampleSize; i++ {
			start := time.Now()
			var err error
			if monitor {
				var raw []byte
				raw, err = clientv2.GetSearchRaw(ctx, httpClient, *queryAddr, key, lastPtr())
				if err == nil {
					var res *tpb.TreeSearchResponse
					res, err = clientv2.DecodeSearch(raw)
					if err == nil {
						var req *tpb.MonitorRequest
						req, err = clientv2.MonitorRequest(key, res, lastPtr())
						if err == nil {
							_, err = clientv2.PostMonitor(ctx, httpClient, *queryAddr, req)
						}
					}
				}
			} else {
				_, err = clientv2.GetSearchRaw(ctx, httpClient, *queryAddr, key, lastPtr())
			}
			duration := time.Since(start)
			if err != nil {
				log.Fatalf("request failed: %v", err)
			}
			total += duration
			if duration < min {
				min = duration
			}
			if duration > max {
				max = duration
			}
		}
		fmt.Printf("Round %d of %d:\n", round+1, *numSamples)
		fmt.Printf("  Min latency: %.5f seconds\n", min.Seconds())
		fmt.Printf("  Max latency: %.5f seconds\n", max.Seconds())
		fmt.Printf("  Avg latency: %.5f seconds\n", (total / time.Duration(*sampleSize)).Seconds())
	}
}

func printFullTreeHead(fth *tpb.FullTreeHead) {
	if fth == nil || fth.TreeHead == nil {
		fmt.Println("Full Tree Head: (missing)")
		return
	}
	fmt.Println("Full Tree Head:")
	fmt.Println("  Tree Head:")
	fmt.Printf("    Tree Size: %v\n", fth.TreeHead.TreeSize)
	ts := time.UnixMilli(fth.TreeHead.Timestamp)
	fmt.Printf("    Timestamp: %v\n", ts.UTC().Format(time.RFC3339))
	fmt.Printf("    Signatures: %d\n", len(fth.TreeHead.Signatures))
	if n := len(fth.Last); n > 0 {
		fmt.Printf("  Consistency Proof: Given (%v entries)\n", n)
	} else {
		fmt.Println("  Consistency Proof: None")
	}
	fmt.Printf("  Auditor Tree Heads: %d\n\n", len(fth.FullAuditorTreeHeads))
}

func printSearchProof(proof *tpb.SearchProof) {
	if proof == nil {
		fmt.Println("Search Proof: (missing)")
		return
	}
	fmt.Println("Search Proof:")
	fmt.Printf("  Pos: %v\n", proof.Pos)
	fmt.Printf("  Inclusion Proof: %v entries\n", len(proof.Inclusion))
	for _, step := range proof.Steps {
		fmt.Printf("  - counter=%v commitment=%x\n", step.GetPrefix().GetCounter(), step.Commitment)
	}
	fmt.Println()
}

func writeFixture(ctx context.Context, httpClient *http.Client, prefix string, key []byte, res *tpb.TreeSearchResponse, raw []byte) {
	if err := clientv2.WriteFixture(ctx, httpClient, *queryAddr, prefix, key, res, raw); err != nil {
		checkErr("write fixture", err)
	}
	fmt.Printf("Saved fixture %s.bin (+ .bin.json), %d bytes\n", prefix, len(raw))
}

func parseUint(value string) (uint64, error) {
	return strconv.ParseUint(value, 10, 64)
}
