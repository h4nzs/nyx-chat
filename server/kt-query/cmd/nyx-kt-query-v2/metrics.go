// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	metricWritesTotal = defineCounter("nyx_kt_query_writes_total",
		"Penulisan entri log KT di proses log, per hasil",
		"result",
	)

	metricReadsTotal = defineCounter("nyx_kt_query_reads_total",
		"Operasi baca log KT, per operasi dan hasil",
		"op", "result",
	)

	metricSnapshotTotal = defineCounter("nyx_kt_query_snapshot_total",
		"Percobaan snapshot lokal basis data log KT, per hasil",
		"result",
	)

	metricTreeSize = defineGauge("nyx_kt_query_tree_size",
		"Ukuran pohon log KT menurut proses log (jumlah update)",
	)

	metricSnapshotLastTimestamp = defineGauge("nyx_kt_query_snapshot_last_timestamp_seconds",
		"Unix timestamp snapshot lokal terakhir yang tersimpan dan terverifikasi (tidak ada sebelum snapshot pertama)",
	)

	metricDistinguishedTimestamp = defineGauge("nyx_kt_query_distinguished_timestamp_seconds",
		"Unix timestamp kunci distinguished yang tersimpan di log (anchor klien tanpa kontak)",
	)

	metricUptimeSeconds = defineGauge("nyx_kt_query_uptime_seconds",
		"Umur proses log KT dalam detik (sejak proses start)",
	)

	metricMetricsRejected = defineCounter("nyx_kt_query_metrics_rejected_total",
		"Percobaan mencatat metrik log KT dengan label tidak sah (indikasi kebocoran identitas ke metrik)",
		"reason",
	)
)

var queryMetricDefs = []metricDef{
	metricWritesTotal,
	metricReadsTotal,
	metricSnapshotTotal,
	metricTreeSize,
	metricSnapshotLastTimestamp,
	metricDistinguishedTimestamp,
	metricUptimeSeconds,
	metricMetricsRejected,
}

var allowedLabelValues = map[string]map[string]bool{
	"result": {
		"ok":        true,
		"duplicate": true,
		"invalid":   true,
		"cancelled": true,
		"error":     true,
		"not_found": true,
	},
	"op": {
		"search":        true,
		"distinguished": true,
		"monitor":       true,
		"head":          true,
		"config":        true,
		"health":        true,
	},
	"reason": {
		"unknown_label_value": true,
		"unknown_metric":      true,
		"wrong_kind":          true,
	},
}

const (
	writeResultOK        = "ok"
	writeResultDuplicate = "duplicate"
	writeResultInvalid   = "invalid"
	writeResultCancelled = "cancelled"
	writeResultError     = "error"
)

const (
	snapshotResultOK    = "ok"
	snapshotResultError = "error"
)

const (
	readResultOK      = "ok"
	readErrorNotFound = "not_found"
	readErrorInvalid  = "invalid"
	readErrorError    = "error"
)

const (
	readOpSearch        = "search"
	readOpDistinguished = "distinguished"
	readOpMonitor       = "monitor"
	readOpHead          = "head"
	readOpConfig        = "config"
	readOpHealth        = "health"
)

const (
	rejectUnknownLabelValue = "unknown_label_value"
	rejectUnknownMetric     = "unknown_metric"
	rejectWrongKind         = "wrong_kind"
)

type metricKind string

const (
	counterKind metricKind = "counter"
	gaugeKind   metricKind = "gauge"
)

type metricDef struct {
	name   string
	kind   metricKind
	help   string
	labels []string
}

func defineMetric(name string, kind metricKind, help string, labels ...string) metricDef {
	if !strings.HasPrefix(name, "nyx_") {
		panic("nama metrik harus berawalan nyx_: " + name)
	}
	for _, label := range labels {
		if _, known := allowedLabelValues[label]; !known {
			panic("nama label tanpa tabel nilai: " + label)
		}
	}
	return metricDef{name: name, kind: kind, help: help, labels: labels}
}

func defineCounter(name, help string, labels ...string) metricDef {
	return defineMetric(name, counterKind, help, labels...)
}

func defineGauge(name, help string, labels ...string) metricDef {
	return defineMetric(name, gaugeKind, help, labels...)
}

type queryMetricsState struct {
	started time.Time

	mu     sync.Mutex
	series map[string]map[string]float64
}

func newQueryMetrics() *queryMetricsState {
	state := &queryMetricsState{started: time.Now(), series: map[string]map[string]float64{}}
	for _, def := range queryMetricDefs {
		state.series[def.name] = map[string]float64{}
		for _, values := range labelCombinations(def.labels) {
			state.series[def.name][seriesKey(values)] = 0
		}
	}
	return state
}

func labelCombinations(labels []string) [][]string {
	acc := [][]string{{}}
	for _, label := range labels {
		next := make([][]string, 0, len(acc))
		for _, prefix := range acc {
			for value := range allowedLabelValues[label] {
				combination := make([]string, 0, len(prefix)+1)
				combination = append(combination, prefix...)
				next = append(next, append(combination, value))
			}
		}
		acc = next
	}
	return acc
}

var queryMetrics = newQueryMetrics()

func seriesKey(values []string) string {
	return strings.Join(values, "\x00")
}

func (m *queryMetricsState) add(def metricDef, delta float64, values ...string) {
	if len(values) != len(def.labels) {
		m.reject(rejectUnknownLabelValue)
		return
	}
	for i, value := range values {
		if !allowedLabelValues[def.labels[i]][value] {
			m.reject(rejectUnknownLabelValue)
			return
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	bucket, known := m.series[def.name]
	if !known {
		m.rejectLocked(rejectUnknownMetric)
		return
	}
	if def.kind == gaugeKind {
		bucket[seriesKey(values)] = delta
		return
	}
	bucket[seriesKey(values)] += delta
}

func (m *queryMetricsState) reject(reason string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.rejectLocked(reason)
}

func (m *queryMetricsState) rejectLocked(reason string) {
	if !allowedLabelValues["reason"][reason] {
		reason = rejectUnknownLabelValue
	}
	m.series[metricMetricsRejected.name][seriesKey([]string{reason})]++
}

func (m *queryMetricsState) write(result string) {
	m.add(metricWritesTotal, 1, result)
}

func (m *queryMetricsState) read(op string, result string) {
	m.add(metricReadsTotal, 1, op, result)
}

func (m *queryMetricsState) snapshot(result string) {
	m.add(metricSnapshotTotal, 1, result)
}

func (m *queryMetricsState) snapshotFailed() {
	m.add(metricSnapshotTotal, 1, snapshotResultError)
}

func (m *queryMetricsState) snapshotStored(at time.Time) {
	m.add(metricSnapshotTotal, 1, snapshotResultOK)
	m.add(metricSnapshotLastTimestamp, float64(at.Unix()))
}

func (m *queryMetricsState) setTreeSize(size uint64) {
	m.add(metricTreeSize, float64(size))
}

func (m *queryMetricsState) setDistinguishedTimestamp(at time.Time) {
	m.add(metricDistinguishedTimestamp, float64(at.Unix()))
}

func (m *queryMetricsState) render() string {
	m.mu.Lock()
	defer m.mu.Unlock()

	var out strings.Builder
	for _, def := range queryMetricDefs {
		out.WriteString("# HELP " + def.name + " " + def.help + "\n")
		out.WriteString("# TYPE " + def.name + " " + string(def.kind) + "\n")

		if def.name == metricUptimeSeconds.name {
			out.WriteString(def.name + " " + strconv.FormatInt(int64(time.Since(m.started).Seconds()), 10) + "\n")
			continue
		}

		keys := make([]string, 0, len(m.series[def.name]))
		for key := range m.series[def.name] {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			labels := ""
			if len(def.labels) > 0 {
				parts := strings.Split(key, "\x00")
				pairs := make([]string, 0, len(parts))
				for i, value := range parts {
					pairs = append(pairs, def.labels[i]+`="`+value+`"`)
				}
				labels = "{" + strings.Join(pairs, ",") + "}"
			}
			out.WriteString(def.name + labels + " " + strconv.FormatFloat(m.series[def.name][key], 'f', -1, 64) + "\n")
		}
	}
	return out.String()
}

var errMetricsAddrNotLoopback = errors.New("alamat metrik harus loopback (127.0.0.1 / ::1)")

func isLoopbackHost(host string) bool {
	if host == "localhost" || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func startQueryMetrics(ctx context.Context, addr string, metrics *queryMetricsState, logf func(string, ...any)) (net.Addr, error) {
	if addr == "" || addr == "0" {
		logf("metrik: dimatikan (alamat %q)", addr)
		return nil, nil
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("alamat metrik %q tidak sah: %w", addr, err)
	}
	if !isLoopbackHost(host) {
		return nil, fmt.Errorf("%w: %s", errMetricsAddrNotLoopback, addr)
	}

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("metrik tidak bisa listen di %s: %w", addr, err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.Header().Set("Allow", http.MethodGet)
			writer.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		writer.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = writer.Write([]byte(metrics.render()))
	})
	mux.HandleFunc("/healthz", func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = writer.Write([]byte("ok\n"))
	})

	server := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
			logf("metrik berhenti: %v", err)
		}
	}()

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
	}()

	logf("metrik: http://%s/metrics (loopback)", listener.Addr().String())
	return listener.Addr(), nil
}
