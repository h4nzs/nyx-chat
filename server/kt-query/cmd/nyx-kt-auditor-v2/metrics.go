// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	metricRoundsTotal = defineCounter("nyx_kt_auditor_rounds_total",
		"Putaran audit auditor KT yang selesai, per hasil",
		"result",
	)

	metricUpdatesVerifiedTotal = defineCounter("nyx_kt_auditor_updates_verified_total",
		"Update log KT yang berhasil diverifikasi auditor, sejak proses hidup",
	)

	metricHeadSendsTotal = defineCounter("nyx_kt_auditor_head_sends_total",
		"Pengiriman tree head auditor ke layanan log, per hasil",
		"result",
	)

	metricTreeSize = defineGauge("nyx_kt_auditor_tree_size",
		"Ukuran pohon log KT menurut auditor (jumlah update yang sudah diverifikasi)",
	)

	metricLastRoundTimestamp = defineGauge("nyx_kt_auditor_last_round_timestamp_seconds",
		"Unix timestamp putaran audit terakhir yang selesai (hasil apa pun)",
	)

	metricLastConsistentTimestamp = defineGauge("nyx_kt_auditor_last_consistent_timestamp_seconds",
		"Unix timestamp putaran audit terakhir yang seluruh buktinya konsisten",
	)

	metricLastHeadTimestamp = defineGauge("nyx_kt_auditor_last_head_timestamp_seconds",
		"Unix timestamp tree head auditor terakhir yang diterima layanan log (tidak ada sebelum kiriman pertama)",
	)

	metricHeadTreeSize = defineGauge("nyx_kt_auditor_head_tree_size",
		"Ukuran pohon pada tree head auditor terakhir yang diterima layanan log",
	)

	metricUptimeSeconds = defineGauge("nyx_kt_auditor_uptime_seconds",
		"Umur proses auditor dalam detik (sejak proses start)",
	)

	metricMetricsRejected = defineCounter("nyx_kt_auditor_metrics_rejected_total",
		"Percobaan mencatat metrik auditor dengan label tidak sah (indikasi kebocoran identitas ke metrik)",
		"reason",
	)
)

var auditorMetricDefs = []metricDef{
	metricRoundsTotal,
	metricUpdatesVerifiedTotal,
	metricHeadSendsTotal,
	metricTreeSize,
	metricLastRoundTimestamp,
	metricLastConsistentTimestamp,
	metricLastHeadTimestamp,
	metricHeadTreeSize,
	metricUptimeSeconds,
	metricMetricsRejected,
}

const (
	resultOK           = "ok"
	resultError        = "error"
	resultInconsistent = "inconsistent"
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

const (
	reasonUnknownMetric = "unknown_metric"
	reasonUnknownLabel  = "unknown_label"
	reasonLabelValue    = "label_value"
	reasonWrongKind     = "wrong_kind"
	reasonWrongValue    = "wrong_value"
)

const maxMetricLabelValueLength = 24

var (
	metricNamePattern  = regexp.MustCompile(`^nyx_[a-z0-9_]+$`)
	metricLabelPattern = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

	forbiddenMetricLabelValues = []*regexp.Regexp{
		regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`),
		regexp.MustCompile(`(?i)^[0-9a-f]{32,}$`),
		regexp.MustCompile(`^[A-Za-z0-9_-]{22,}$`),
		regexp.MustCompile(`^\d{1,3}(\.\d{1,3}){3}$`),
		regexp.MustCompile(`(?i)(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}`),
		regexp.MustCompile(`@`),
	}
)

var declaredAuditorMetrics = map[string]metricDef{}

func defineMetric(kind metricKind, name, help string, labels []string) metricDef {
	if !metricNamePattern.MatchString(name) {
		panic("nama metrik tidak sah (harus nyx_<snake_case>): " + name)
	}
	if _, exists := declaredAuditorMetrics[name]; exists {
		panic("metrik sudah dideklarasikan: " + name)
	}
	for _, label := range labels {
		if !metricLabelPattern.MatchString(label) {
			panic("nama label tidak sah pada " + name + ": " + label)
		}
	}
	def := metricDef{name: name, kind: kind, help: help, labels: labels}
	declaredAuditorMetrics[name] = def
	return def
}

func defineCounter(name, help string, labels ...string) metricDef {
	return defineMetric(counterKind, name, help, labels)
}

func defineGauge(name, help string, labels ...string) metricDef {
	return defineMetric(gaugeKind, name, help, labels)
}

func isSafeLabelValue(value string) bool {
	if value == "" || len(value) > maxMetricLabelValueLength {
		return false
	}
	for _, pattern := range forbiddenMetricLabelValues {
		if pattern.MatchString(value) {
			return false
		}
	}
	return true
}

type metricSeries struct {
	labels map[string]string
	value  float64
}

type auditorMetrics struct {
	mu        sync.Mutex
	series    map[string]map[string]*metricSeries
	startedAt time.Time
	now       func() time.Time
}

func newAuditorMetrics() *auditorMetrics {
	return &auditorMetrics{series: map[string]map[string]*metricSeries{}, now: time.Now}
}

func (m *auditorMetrics) markStarted(moment time.Time) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.startedAt = moment
}

func (m *auditorMetrics) inc(def metricDef, labels map[string]string) {
	m.add(def, labels, 1)
}

func (m *auditorMetrics) add(def metricDef, labels map[string]string, delta float64) {
	if def.kind != counterKind {
		m.reject(reasonWrongKind)
		return
	}
	if math.IsNaN(delta) || math.IsInf(delta, 0) || delta <= 0 {
		m.reject(reasonWrongValue)
		return
	}
	series, ok := m.lookup(def, labels)
	if !ok {
		return
	}
	series.value += delta
}

func (m *auditorMetrics) set(def metricDef, labels map[string]string, value float64) {
	if def.kind != gaugeKind {
		m.reject(reasonWrongKind)
		return
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		m.reject(reasonWrongValue)
		return
	}
	series, ok := m.lookup(def, labels)
	if !ok {
		return
	}
	series.value = value
}

func (m *auditorMetrics) setTimestamp(def metricDef, labels map[string]string, moment time.Time) {
	m.set(def, labels, float64(moment.UnixMilli())/1000)
}

func (m *auditorMetrics) lookup(def metricDef, labels map[string]string) (*metricSeries, bool) {
	if m == nil {
		return nil, false
	}
	if _, declared := declaredAuditorMetrics[def.name]; !declared {
		m.reject(reasonUnknownMetric)
		return nil, false
	}
	if len(labels) != len(def.labels) {
		m.reject(reasonUnknownLabel)
		return nil, false
	}
	for name, value := range labels {
		if !containsString(def.labels, name) {
			m.reject(reasonUnknownLabel)
			return nil, false
		}
		if !isSafeLabelValue(value) {
			m.reject(reasonLabelValue)
			return nil, false
		}
	}

	key := seriesKey(labels)
	m.mu.Lock()
	defer m.mu.Unlock()
	byName, exists := m.series[def.name]
	if !exists {
		byName = map[string]*metricSeries{}
		m.series[def.name] = byName
	}
	series, exists := byName[key]
	if !exists {
		copied := make(map[string]string, len(labels))
		for name, value := range labels {
			copied[name] = value
		}
		series = &metricSeries{labels: copied}
		byName[key] = series
	}
	return series, true
}

func (m *auditorMetrics) reject(reason string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	byName, exists := m.series[metricMetricsRejected.name]
	if !exists {
		byName = map[string]*metricSeries{}
		m.series[metricMetricsRejected.name] = byName
	}
	key := seriesKey(map[string]string{"reason": reason})
	series, exists := byName[key]
	if !exists {
		series = &metricSeries{labels: map[string]string{"reason": reason}}
		byName[key] = series
	}
	series.value++
}

func (m *auditorMetrics) value(def metricDef, labels map[string]string) (float64, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	byName, exists := m.series[def.name]
	if !exists {
		return 0, false
	}
	series, exists := byName[seriesKey(labels)]
	if !exists {
		return 0, false
	}
	return series.value, true
}

func (m *auditorMetrics) recordRound(moment time.Time, result string) {
	if m == nil {
		return
	}
	m.inc(metricRoundsTotal, map[string]string{"result": result})
	m.setTimestamp(metricLastRoundTimestamp, nil, moment)
	if result == resultOK {
		m.setTimestamp(metricLastConsistentTimestamp, nil, moment)
	}
}

func (m *auditorMetrics) recordHeadSent(moment time.Time, result string, treeSize uint64) {
	if m == nil {
		return
	}
	m.inc(metricHeadSendsTotal, map[string]string{"result": result})
	if result == resultOK {
		m.setTimestamp(metricLastHeadTimestamp, nil, moment)
		m.set(metricHeadTreeSize, nil, float64(treeSize))
	}
}

func seriesKey(labels map[string]string) string {
	names := make([]string, 0, len(labels))
	for name := range labels {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, name+"="+labels[name])
	}
	return strings.Join(parts, ",")
}

func escapeMetricLabelValue(value string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)
	return replacer.Replace(value)
}

func containsString(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}

func formatMetricSample(name string, labels map[string]string, value float64) string {
	keys := make([]string, 0, len(labels))
	for key := range labels {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	if len(keys) == 0 {
		return name + " " + formatMetricNumber(value)
	}
	parts := make([]string, 0, len(keys))
	for _, key := range keys {
		parts = append(parts, key+`="`+escapeMetricLabelValue(labels[key])+`"`)
	}
	return name + "{" + strings.Join(parts, ",") + "} " + formatMetricNumber(value)
}

func formatMetricNumber(value float64) string {
	return strconv.FormatFloat(value, 'f', -1, 64)
}

func (m *auditorMetrics) renderMetricsText() string {
	m.syncUptime()
	var builder strings.Builder
	for _, def := range auditorMetricDefs {
		builder.WriteString("# HELP " + def.name + " " + strings.ReplaceAll(def.help, "\n", " ") + "\n")
		builder.WriteString("# TYPE " + def.name + " " + string(def.kind) + "\n")
		if m == nil {
			continue
		}
		m.mu.Lock()
		byName := m.series[def.name]
		keys := make([]string, 0, len(byName))
		for key := range byName {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			series := byName[key]
			builder.WriteString(formatMetricSample(def.name, series.labels, series.value) + "\n")
		}
		m.mu.Unlock()
	}
	return builder.String()
}

func (m *auditorMetrics) syncUptime() {
	if m == nil {
		return
	}
	m.mu.Lock()
	startedAt := m.startedAt
	m.mu.Unlock()
	if startedAt.IsZero() {
		return
	}
	now := m.now
	if now == nil {
		now = time.Now
	}
	if elapsed := now().Sub(startedAt); elapsed > 0 {
		m.set(metricUptimeSeconds, nil, elapsed.Seconds())
	}
}

var errMetricsAddrNotLoopback = errors.New("alamat metrik harus loopback (127.0.0.1 / ::1)")

func startAuditorMetrics(ctx context.Context, addr string, metrics *auditorMetrics, logf func(string, ...any)) (net.Addr, error) {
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
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		body := metrics.renderMetricsText()
		writer.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		writer.Header().Set("Cache-Control", "no-store")
		writer.Header().Set("Content-Length", strconv.Itoa(len(body)))
		_, _ = writer.Write([]byte(body))
	})

	server := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
	}

	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logf("metrik: exporter berhenti: %v", err)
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

func isLoopbackHost(host string) bool {
	switch host {
	case "localhost":
		return true
	case "":
		return false
	}
	if parsed := net.ParseIP(host); parsed != nil {
		return parsed.IsLoopback()
	}
	return false
}
