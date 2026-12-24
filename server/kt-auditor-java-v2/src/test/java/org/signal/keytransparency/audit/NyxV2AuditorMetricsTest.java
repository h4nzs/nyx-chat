/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Tests for the NYX KT v2 Java auditor Prometheus exporter and privacy guard.
 */

package org.signal.keytransparency.audit;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import org.junit.jupiter.api.Test;

class NyxV2AuditorMetricsTest {
  @Test
  void rendersPrometheusMetricsWithCountersGaugesAndUptime() {
    final NyxV2AuditorMetrics metrics = new NyxV2AuditorMetrics(1_700_000_000_000L);
    metrics.recordRound(1_700_000_010_500L, "ok");
    metrics.recordHeadSent(1_700_000_010_500L, "ok", 42);
    metrics.recordHeadSent(1_700_000_020_000L, "error", 0);
    metrics.incrementUpdatesVerified(42);
    metrics.setTreeSize(42);

    final String body = metrics.renderMetricsText(1_700_000_060_000L);

    assertTrue(body.contains("# TYPE nyx_kt_auditor_rounds_total counter\n"));
    assertTrue(body.contains("nyx_kt_auditor_rounds_total{result=\"ok\"} 1\n"));
    assertTrue(body.contains("nyx_kt_auditor_head_sends_total{result=\"error\"} 1\n"));
    assertTrue(body.contains("nyx_kt_auditor_updates_verified_total 1\n"));
    assertTrue(body.contains("nyx_kt_auditor_tree_size 42\n"));
    assertTrue(body.contains("nyx_kt_auditor_head_tree_size 42\n"));
    assertTrue(body.contains("nyx_kt_auditor_last_head_timestamp_seconds 1700000010.5\n"));
    assertTrue(body.contains("nyx_kt_auditor_uptime_seconds 60\n"));
    assertTrue(body.contains("# HELP nyx_kt_auditor_metrics_rejected_total "));
  }

  @Test
  void rejectsIdentityShapedLabelValuesWithoutCreatingASeries() {
    final NyxV2AuditorMetrics metrics = new NyxV2AuditorMetrics(1_700_000_000_000L);
    metrics.recordRound(1_700_000_010_000L, "user@example.com");
    metrics.recordHeadSent(1_700_000_010_000L, "203.0.113.7", 1);

    final String body = metrics.renderMetricsText(1_700_000_010_000L);

    assertFalse(body.contains("user@example.com"));
    assertFalse(body.contains("203.0.113.7"));
    assertTrue(body.contains("nyx_kt_auditor_metrics_rejected_total{reason=\"label_value\"} 2\n"));
    assertFalse(body.contains("nyx_kt_auditor_rounds_total{result=\"user@example.com\"}"));
  }

  @Test
  void exporterRefusesNonLoopbackAddressesAndServesOnlyGetMetrics() throws Exception {
    final NyxV2AuditorMetrics metrics = new NyxV2AuditorMetrics(1_700_000_000_000L);
    metrics.recordRound(1_700_000_010_000L, "ok");

    assertThrows(IllegalArgumentException.class,
        () -> NyxV2AuditorMetrics.startExporter("0.0.0.0:9469", metrics));
    assertThrows(IllegalArgumentException.class,
        () -> NyxV2AuditorMetrics.startExporter("10.44.0.7:9469", metrics));
    assertNull(NyxV2AuditorMetrics.startExporter("0", metrics));

    final HttpServer server = NyxV2AuditorMetrics.startExporter("127.0.0.1:0", metrics);
    assertNotNull(server);
    try {
      final int port = server.getAddress().getPort();
      final HttpClient client = HttpClient.newHttpClient();
      final HttpResponse<String> response = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/metrics")).GET().build(),
          HttpResponse.BodyHandlers.ofString());
      assertTrue(response.statusCode() == 200);
      assertTrue(response.headers().firstValue("Content-Type").orElse("").startsWith("text/plain"));
      assertTrue(response.body().contains("nyx_kt_auditor_rounds_total{result=\"ok\"} 1\n"));

      final HttpResponse<String> post = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/metrics"))
              .POST(HttpRequest.BodyPublishers.noBody()).build(),
          HttpResponse.BodyHandlers.ofString());
      assertTrue(post.statusCode() == 405);
    } finally {
      server.stop(0);
    }
  }

}
