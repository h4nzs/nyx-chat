// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestDeklarasiMetrikAuditorKonsisten(t *testing.T) {
	if len(auditorMetricDefs) != len(declaredAuditorMetrics) {
		t.Fatalf("%d metrics in render list, %d declared", len(auditorMetricDefs), len(declaredAuditorMetrics))
	}

	seen := map[string]bool{}
	for _, def := range auditorMetricDefs {
		if !metricNamePattern.MatchString(def.name) {
			t.Errorf("invalid metric name: %s", def.name)
		}
		if seen[def.name] {
			t.Errorf("metric declared twice: %s", def.name)
		}
		seen[def.name] = true
		if def.help == "" {
			t.Errorf("metric %s has no help", def.name)
		}
		if def.kind != counterKind && def.kind != gaugeKind {
			t.Errorf("metric %s has unknown kind: %q", def.name, def.kind)
		}
		if _, ok := declaredAuditorMetrics[def.name]; !ok {
			t.Errorf("metric %s not in the declaration registry", def.name)
		}
		for _, label := range def.labels {
			if !metricLabelPattern.MatchString(label) {
				t.Errorf("metric %s has invalid label: %q", def.name, label)
			}
		}
	}

	for _, def := range []metricDef{
		metricRoundsTotal, metricUpdatesVerifiedTotal, metricHeadSendsTotal,
		metricTreeSize, metricLastRoundTimestamp, metricLastConsistentTimestamp,
		metricLastHeadTimestamp, metricHeadTreeSize, metricUptimeSeconds,
		metricMetricsRejected,
	} {
		if _, ok := declaredAuditorMetrics[def.name]; !ok {
			t.Errorf("metric %s is used by the runner but not declared", def.name)
		}
	}
}

func TestAuditorMetricsMenolakLabelTidakSah(t *testing.T) {
	cases := []struct {
		name   string
		def    metricDef
		labels map[string]string
		kind   string
		reason string
	}{
		{
			name:   "unknown metric",
			def:    metricDef{name: "nyx_kt_auditor_missing", kind: counterKind},
			labels: nil,
			kind:   "counter",
			reason: reasonUnknownMetric,
		},
		{
			name:   "undeclared label",
			def:    metricRoundsTotal,
			labels: map[string]string{"result": resultOK, "userId": "abc"},
			kind:   "counter",
			reason: reasonUnknownLabel,
		},
		{
			name:   "missing label",
			def:    metricRoundsTotal,
			labels: nil,
			kind:   "counter",
			reason: reasonUnknownLabel,
		},
		{
			name:   "UUID value",
			def:    metricRoundsTotal,
			labels: map[string]string{"result": "3f1b0d1e-6a3a-4a2b-9c8f-1d2e3f4a5b6c"},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "long hexadecimal value",
			def:    metricRoundsTotal,
			labels: map[string]string{"result": strings.Repeat("ab", 32)},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "long base64url value",
			def:    metricRoundsTotal,
			labels: map[string]string{"result": "QWxhZGRpbjpvcGVuIHNlc2FtZQ"},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "IPv4 value",
			def:    metricHeadSendsTotal,
			labels: map[string]string{"result": "203.0.113.7"},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "email value",
			def:    metricHeadSendsTotal,
			labels: map[string]string{"result": "user@example.com"},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "empty value",
			def:    metricHeadSendsTotal,
			labels: map[string]string{"result": ""},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "value too long (25 characters)",
			def:    metricHeadSendsTotal,
			labels: map[string]string{"result": strings.Repeat("a", 25)},
			kind:   "counter",
			reason: reasonLabelValue,
		},
		{
			name:   "gauge set through a counter",
			def:    metricTreeSize,
			labels: nil,
			kind:   "counter",
			reason: reasonWrongKind,
		},
		{
			name:   "counter set through a gauge",
			def:    metricRoundsTotal,
			labels: map[string]string{"result": resultOK},
			kind:   "gauge",
			reason: reasonWrongKind,
		},
	}

	for _, kasus := range cases {
		t.Run(kasus.name, func(t *testing.T) {
			metrics := newAuditorMetrics()
			switch kasus.kind {
			case "counter":
				metrics.add(kasus.def, kasus.labels, 1)
			case "gauge":
				metrics.set(kasus.def, kasus.labels, 1)
			}

			if _, ok := metrics.value(kasus.def, kasus.labels); ok {
				t.Fatalf("series %s%v created even though the label was rejected", kasus.def.name, kasus.labels)
			}
			got, ok := metrics.value(metricMetricsRejected, map[string]string{"reason": kasus.reason})
			if !ok || got != 1 {
				t.Fatalf("nyx_kt_auditor_metrics_rejected_total{reason=%q} = %v (present=%v), want 1",
					kasus.reason, got, ok)
			}
		})
	}

	t.Run("NaN value and zero delta rejected", func(t *testing.T) {
		metrics := newAuditorMetrics()
		metrics.set(metricTreeSize, nil, math.NaN())
		metrics.add(metricRoundsTotal, map[string]string{"result": resultOK}, 0)
		if _, ok := metrics.value(metricTreeSize, nil); ok {
			t.Error("NaN gauge accepted")
		}
		if _, ok := metrics.value(metricRoundsTotal, map[string]string{"result": resultOK}); ok {
			t.Error("counter with delta 0 accepted")
		}
		if got, _ := metrics.value(metricMetricsRejected, map[string]string{"reason": reasonWrongValue}); got != 2 {
			t.Errorf("kind/value rejections = %v, want 2", got)
		}
	})

	t.Run("valid enum value accepted", func(t *testing.T) {
		metrics := newAuditorMetrics()
		metrics.recordRound(time.Unix(1_700_000_000, 0), resultInconsistent)
		if got, ok := metrics.value(metricRoundsTotal, map[string]string{"result": resultInconsistent}); !ok || got != 1 {
			t.Fatalf("series result=inconsistent not recorded: %v (present=%v)", got, ok)
		}
		if _, ok := metrics.value(metricMetricsRejected, map[string]string{"reason": reasonLabelValue}); ok {
			t.Error("valid enum value rejected instead")
		}
	})
}

func TestAuditorMetricsRenderFormatPrometheus(t *testing.T) {
	metrics := newAuditorMetrics()
	metrics.inc(metricUpdatesVerifiedTotal, nil)
	metrics.inc(metricUpdatesVerifiedTotal, nil)
	metrics.set(metricTreeSize, nil, 10)
	metrics.recordRound(time.Unix(1_700_000_000, 500_000_000), resultOK)
	metrics.recordRound(time.Unix(1_700_000_060, 0), resultError)
	metrics.recordHeadSent(time.Unix(1_700_000_060, 0), resultOK, 9)
	metrics.inc(metricRoundsTotal, map[string]string{"result": `a"b\c`})

	body := metrics.renderMetricsText()

	for _, def := range auditorMetricDefs {
		if !strings.Contains(body, "# HELP "+def.name+" ") {
			t.Errorf("render missing # HELP %s", def.name)
		}
		if !strings.Contains(body, "# TYPE "+def.name+" "+string(def.kind)+"\n") {
			t.Errorf("render missing # TYPE %s", def.name)
		}
	}

	wajibAda := []string{
		"nyx_kt_auditor_updates_verified_total 2\n",
		"nyx_kt_auditor_tree_size 10\n",
		`nyx_kt_auditor_rounds_total{result="a\"b\\c"} 1`,
		`nyx_kt_auditor_rounds_total{result="ok"} 1`,
		`nyx_kt_auditor_rounds_total{result="error"} 1`,
		`nyx_kt_auditor_head_sends_total{result="ok"} 1`,
		"nyx_kt_auditor_last_head_timestamp_seconds 1700000060\n",
		"nyx_kt_auditor_head_tree_size 9\n",
	}
	for _, line := range wajibAda {
		if !strings.Contains(body, line) {
			t.Errorf("render missing %q\n---\n%s", line, body)
		}
	}

	if !strings.Contains(body, "nyx_kt_auditor_last_round_timestamp_seconds 1700000060\n") {
		t.Errorf("last round timestamp mismatch:\n%s", body)
	}

	if body != metrics.renderMetricsText() {
		t.Error("two consecutive renders differ (non-deterministic order)")
	}
	if !strings.HasSuffix(body, "\n") {
		t.Error("exposition must end with a newline")
	}
}

func TestStartAuditorMetricsMenolakAlamatBukanLoopback(t *testing.T) {
	for _, addr := range []string{"0.0.0.0:9466", "10.0.0.5:9466", "[::]:9466", "172.17.0.1:9466"} {
		if _, err := startAuditorMetrics(context.Background(), addr, newAuditorMetrics(), func(string, ...any) {}); !errors.Is(err, errMetricsAddrNotLoopback) {
			t.Errorf("address %q: error = %v, want errMetricsAddrNotLoopback", addr, err)
		}
	}

	for _, addr := range []string{"9466", "127.0.0.1"} {
		if _, err := startAuditorMetrics(context.Background(), addr, newAuditorMetrics(), func(string, ...any) {}); err == nil {
			t.Errorf("address %q accepted even though invalid", addr)
		}
	}

	t.Run("disabled with 0", func(t *testing.T) {
		addr, err := startAuditorMetrics(context.Background(), "0", newAuditorMetrics(), func(string, ...any) {})
		if err != nil {
			t.Fatalf("stop the exporter: %v", err)
		}
		if addr != nil {
			t.Fatalf("exporter off but returned address %v", addr)
		}
	})
}

func TestStartAuditorMetricsMenyajikanEksposisi(t *testing.T) {
	metrics := newAuditorMetrics()
	metrics.recordRound(time.Now(), resultOK)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var (
		logsMu sync.Mutex
		logs   []string
	)
	addr, err := startAuditorMetrics(ctx, "127.0.0.1:0", metrics, func(format string, args ...any) {
		logsMu.Lock()
		defer logsMu.Unlock()
		logs = append(logs, fmt.Sprintf(format, args...))
	})
	if err != nil {
		t.Fatalf("start exporter: %v", err)
	}
	if addr == nil {
		t.Fatal("exporter returned no address")
	}
	host, port, err := net.SplitHostPort(addr.String())
	if err != nil {
		t.Fatalf("exporter address invalid: %v", err)
	}
	if !isLoopbackHost(host) {
		t.Fatalf("exporter listens on %s, not loopback", host)
	}
	base := "http://" + net.JoinHostPort(host, port)
	logsMu.Lock()
	reported := append([]string(nil), logs...)
	logsMu.Unlock()
	if len(reported) == 0 || !strings.Contains(reported[0], "/metrics (loopback)") {
		t.Errorf("exporter did not report a loopback address: %v", reported)
	}

	client := &http.Client{Timeout: 5 * time.Second}
	response, err := client.Get(base + "/metrics")
	if err != nil {
		t.Fatalf("GET /metrics: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /metrics = %d, want 200", response.StatusCode)
	}
	if got := response.Header.Get("Content-Type"); !strings.HasPrefix(got, "text/plain; version=0.0.4") {
		t.Errorf("Content-Type = %q", got)
	}
	if got := response.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if !strings.Contains(string(body), `nyx_kt_auditor_rounds_total{result="ok"} 1`) {
		t.Errorf("exposition missing the round series:\n%s", body)
	}

	t.Run("other paths 404 and other methods 405", func(t *testing.T) {
		notFound, err := client.Get(base + "/")
		if err != nil {
			t.Fatalf("GET /: %v", err)
		}
		notFound.Body.Close()
		if notFound.StatusCode != http.StatusNotFound {
			t.Errorf("GET / = %d, want 404", notFound.StatusCode)
		}

		posted, err := client.Post(base+"/metrics", "text/plain", strings.NewReader(""))
		if err != nil {
			t.Fatalf("POST /metrics: %v", err)
		}
		posted.Body.Close()
		if posted.StatusCode != http.StatusMethodNotAllowed {
			t.Errorf("POST /metrics = %d, want 405", posted.StatusCode)
		}
	})

	t.Run("exporter stops when the context is cancelled", func(t *testing.T) {
		cancel()
		deadline := time.Now().Add(5 * time.Second)
		for {
			if _, err := client.Get(base + "/metrics"); err != nil {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal("exporter still accepts requests after the context is cancelled")
			}
			time.Sleep(20 * time.Millisecond)
		}
	})
}

func TestRunnerMencatatMetrikAudit(t *testing.T) {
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

	metrics := fixture.runner.metrics
	if got, _ := metrics.value(metricUpdatesVerifiedTotal, nil); got != 10 {
		t.Errorf("updates_verified_total = %v, want 10", got)
	}
	if got, _ := metrics.value(metricTreeSize, nil); got != 10 {
		t.Errorf("tree_size = %v, want 10", got)
	}
	if got, _ := metrics.value(metricHeadSendsTotal, map[string]string{"result": resultOK}); got != 3 {
		t.Errorf("head_sends_total{result=ok} = %v, want 3", got)
	}
	if got, ok := metrics.value(metricLastHeadTimestamp, nil); !ok || got != 0 {
		t.Errorf("last_head_timestamp = %v (present=%v), want 0 (test clock Unix(0,0))", got, ok)
	}
	if got, _ := metrics.value(metricHeadTreeSize, nil); got != 9 {
		t.Errorf("head_tree_size = %v, want 9", got)
	}
}

func TestRunnerMencatatHeadDitolakDanPutaran(t *testing.T) {
	updates := successVectorUpdates(t)

	t.Run("SetAuditorHead rejected", func(t *testing.T) {
		fixture := newRunnerFixture(t, updates, 1, time.Hour)
		fixture.client.headErr = errors.New("auditor not configured")
		if err := fixture.runner.loadState(); err != nil {
			t.Fatalf("loadState: %v", err)
		}

		jalankanSampaiPutaranTercatat(t, fixture.runner)

		metrics := fixture.runner.metrics
		if got, _ := metrics.value(metricHeadSendsTotal, map[string]string{"result": resultError}); got < 1 {
			t.Errorf("head_sends_total{result=error} = %v, want >= 1", got)
		}
		if _, ok := metrics.value(metricLastHeadTimestamp, nil); ok {
			t.Error("last_head_timestamp set even though all tree heads were rejected")
		}
		if got, _ := metrics.value(metricRoundsTotal, map[string]string{"result": resultError}); got < 1 {
			t.Errorf("rounds_total{result=error} = %v, want >= 1", got)
		}
		if _, ok := metrics.value(metricLastConsistentTimestamp, nil); ok {
			t.Error("last consistent round set even though the round failed")
		}
	})

	t.Run("putaran konsisten", func(t *testing.T) {
		fixture := newRunnerFixture(t, updates, 1000, 0)
		if err := fixture.runner.loadState(); err != nil {
			t.Fatalf("loadState: %v", err)
		}

		jalankanSampaiPutaranTercatat(t, fixture.runner)

		metrics := fixture.runner.metrics
		if got, _ := metrics.value(metricRoundsTotal, map[string]string{"result": resultOK}); got < 1 {
			t.Errorf("rounds_total{result=ok} = %v, want >= 1", got)
		}
		if _, ok := metrics.value(metricLastConsistentTimestamp, nil); !ok {
			t.Error("last_consistent_timestamp is not set on a clean round")
		}
		if _, ok := metrics.value(metricRoundsTotal, map[string]string{"result": resultInconsistent}); ok {
			t.Error("rounds_total{result=inconsistent} is set on a valid history")
		}
	})
}

func jalankanSampaiPutaranTercatat(t *testing.T, runner *auditorRunner) {
	t.Helper()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := runner.run(ctx); err != nil {
			t.Errorf("run: %v", err)
		}
	}()

	deadline := time.Now().Add(5 * time.Second)
	for totalRoundCount(runner.metrics) == 0 {
		if time.Now().After(deadline) {
			cancel()
			<-done
			t.Fatal("no audit round recorded in the metrics")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
}

func TestUptimeProsesDirenderDariJamStart(t *testing.T) {
	metrics := newAuditorMetrics()

	if _, ok := metrics.value(metricUptimeSeconds, nil); ok {
		t.Fatal("uptime set before markStarted")
	}

	started := time.Unix(1_000_000, 0)
	metrics.markStarted(started)
	metrics.now = func() time.Time { return started.Add(90 * time.Minute) }

	body := metrics.renderMetricsText()
	if !strings.Contains(body, "nyx_kt_auditor_uptime_seconds 5400\n") {
		t.Fatalf("exposition missing process age 5400 seconds:\n%s", body)
	}
	if got, _ := metrics.value(metricUptimeSeconds, nil); got != 5400 {
		t.Errorf("uptime = %v, want 5400", got)
	}
}

func TestRunnerMencatatJamStartProses(t *testing.T) {
	fixture := newRunnerFixture(t, successVectorUpdates(t), 1, time.Hour)

	fixture.runner.metrics.now = func() time.Time { return time.Unix(120, 0) }
	body := fixture.runner.metrics.renderMetricsText()
	if !strings.Contains(body, "nyx_kt_auditor_uptime_seconds 120\n") {
		t.Fatalf("exposition does not include process age from the runner start clock:\n%s", body)
	}
}

func totalRoundCount(metrics *auditorMetrics) float64 {
	total := 0.0
	for _, result := range []string{resultOK, resultError, resultInconsistent} {
		if value, ok := metrics.value(metricRoundsTotal, map[string]string{"result": result}); ok {
			total += value
		}
	}
	return total
}
