/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Forked for NYX KT v2 (see NOTICE §4): loopback Prometheus exporter for the
 * Java auditor. Metric names match the Go auditor so alert rules stay valid.
 */

package org.signal.keytransparency.audit;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.math.BigDecimal;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

final class NyxV2AuditorMetrics {
  private record Def(String name, String type, String help, String label) {}

  private static final String RESULT_OK = "ok";
  private static final String RESULT_ERROR = "error";
  private static final String RESULT_INCONSISTENT = "inconsistent";

  private static final String ROUNDS_TOTAL = "nyx_kt_auditor_rounds_total";
  private static final String UPDATES_VERIFIED_TOTAL = "nyx_kt_auditor_updates_verified_total";
  private static final String HEAD_SENDS_TOTAL = "nyx_kt_auditor_head_sends_total";
  private static final String TREE_SIZE = "nyx_kt_auditor_tree_size";
  private static final String LAST_ROUND_TIMESTAMP = "nyx_kt_auditor_last_round_timestamp_seconds";
  private static final String LAST_CONSISTENT_TIMESTAMP =
      "nyx_kt_auditor_last_consistent_timestamp_seconds";
  private static final String LAST_HEAD_TIMESTAMP = "nyx_kt_auditor_last_head_timestamp_seconds";
  private static final String HEAD_TREE_SIZE = "nyx_kt_auditor_head_tree_size";
  private static final String UPTIME_SECONDS = "nyx_kt_auditor_uptime_seconds";
  private static final String METRICS_REJECTED = "nyx_kt_auditor_metrics_rejected_total";

  private static final List<Def> DEFS = List.of(
      new Def(ROUNDS_TOTAL, "counter", "Completed KT auditor audit rounds, per result", "result"),
      new Def(UPDATES_VERIFIED_TOTAL, "counter",
          "KT log updates successfully verified by the auditor since process start", null),
      new Def(HEAD_SENDS_TOTAL, "counter",
          "Auditor tree head submissions to the log service, per result", "result"),
      new Def(TREE_SIZE, "gauge",
          "KT log tree size according to the auditor (number of verified updates)", null),
      new Def(LAST_ROUND_TIMESTAMP, "gauge",
          "Unix timestamp of the last completed audit round (any result)", null),
      new Def(LAST_CONSISTENT_TIMESTAMP, "gauge",
          "Unix timestamp of the last audit round where all proofs were consistent", null),
      new Def(LAST_HEAD_TIMESTAMP, "gauge",
          "Unix timestamp of the last auditor tree head accepted by the log service (absent before the first send)",
          null),
      new Def(HEAD_TREE_SIZE, "gauge",
          "Tree size at the last auditor tree head accepted by the log service", null),
      new Def(UPTIME_SECONDS, "gauge", "Auditor process age in seconds (since process start)", null),
      new Def(METRICS_REJECTED, "counter",
          "Attempts to record an auditor metric with an invalid label (indicates identity leaking into metrics)",
          "reason"));

  private static final Map<String, Def> BY_NAME = new LinkedHashMap<>();

  static {
    for (final Def def : DEFS) {
      BY_NAME.put(def.name(), def);
    }
  }

  private final Map<String, Map<String, Double>> series = new LinkedHashMap<>();
  private final long startedAtMillis;

  NyxV2AuditorMetrics() {
    this(System.currentTimeMillis());
  }

  NyxV2AuditorMetrics(final long startedAtMillis) {
    this.startedAtMillis = startedAtMillis;
  }

  synchronized void recordRound(final long timestampMillis, final String result) {
    addCounter(ROUNDS_TOTAL, result);
    setGauge(LAST_ROUND_TIMESTAMP, null, timestampMillis / 1000.0);
    if (RESULT_OK.equals(result)) {
      setGauge(LAST_CONSISTENT_TIMESTAMP, null, timestampMillis / 1000.0);
    }
  }

  synchronized void recordHeadSent(final long timestampMillis, final String result, final long treeSize) {
    addCounter(HEAD_SENDS_TOTAL, result);
    if (RESULT_OK.equals(result)) {
      setGauge(LAST_HEAD_TIMESTAMP, null, timestampMillis / 1000.0);
      setGauge(HEAD_TREE_SIZE, null, treeSize);
    }
  }

  synchronized void incrementUpdatesVerified(final long treeSize) {
    addCounter(UPDATES_VERIFIED_TOTAL, null);
    setGauge(TREE_SIZE, null, treeSize);
  }

  synchronized void setTreeSize(final long treeSize) {
    setGauge(TREE_SIZE, null, treeSize);
  }

  private boolean isAllowedResult(final String metricName, final String result) {
    if (ROUNDS_TOTAL.equals(metricName)) {
      return RESULT_OK.equals(result) || RESULT_ERROR.equals(result)
          || RESULT_INCONSISTENT.equals(result);
    }
    if (HEAD_SENDS_TOTAL.equals(metricName)) {
      return RESULT_OK.equals(result) || RESULT_ERROR.equals(result);
    }
    return false;
  }

  private void addCounter(final String name, final String labelValue) {
    final Def def = BY_NAME.get(name);
    if (def == null || !"counter".equals(def.type())) {
      bumpRejected("unknown_metric");
      return;
    }
    if (def.label() != null && !isAllowedResult(name, labelValue)) {
      bumpRejected("label_value");
      return;
    }
    if (def.label() == null && labelValue != null) {
      bumpRejected("unknown_label");
      return;
    }
    final String key = labelValue == null ? "" : labelValue;
    final Map<String, Double> values = series.computeIfAbsent(name, ignored -> new LinkedHashMap<>());
    values.merge(key, 1.0, Double::sum);
  }

  private void setGauge(final String name, final String labelValue, final double value) {
    final Def def = BY_NAME.get(name);
    if (def == null || !"gauge".equals(def.type())) {
      bumpRejected("unknown_metric");
      return;
    }
    if (labelValue != null) {
      bumpRejected("unknown_label");
      return;
    }
    if (!Double.isFinite(value)) {
      bumpRejected("wrong_value");
      return;
    }
    final Map<String, Double> values = series.computeIfAbsent(name, ignored -> new LinkedHashMap<>());
    values.put("", value);
  }

  private void bumpRejected(final String reason) {
    final Map<String, Double> values = series.computeIfAbsent(METRICS_REJECTED, ignored -> new LinkedHashMap<>());
    values.merge(reason, 1.0, Double::sum);
  }

  synchronized String renderMetricsText() {
    return renderMetricsText(System.currentTimeMillis());
  }

  synchronized String renderMetricsText(final long nowMillis) {
    final long elapsed = nowMillis - startedAtMillis;
    if (elapsed > 0) {
      final Map<String, Double> uptime = series.computeIfAbsent(UPTIME_SECONDS, ignored -> new LinkedHashMap<>());
      uptime.put("", elapsed / 1000.0);
    }

    final StringBuilder out = new StringBuilder();
    for (final Def def : DEFS) {
      out.append("# HELP ").append(def.name()).append(' ').append(def.help()).append('\n');
      out.append("# TYPE ").append(def.name()).append(' ').append(def.type()).append('\n');
      final Map<String, Double> values = series.get(def.name());
      if (values == null) {
        continue;
      }
      final List<String> keys = new ArrayList<>(values.keySet());
      keys.sort(String::compareTo);
      for (final String key : keys) {
        out.append(def.name());
        if (def.label() != null) {
          out.append('{').append(def.label()).append("=\"").append(escapeLabelValue(key)).append("\"}");
        }
        out.append(' ').append(formatNumber(values.get(key))).append('\n');
      }
    }
    return out.toString();
  }

  private static String escapeLabelValue(final String value) {
    return value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n");
  }

  private static String formatNumber(final double value) {
    if (value == Math.rint(value) && Math.abs(value) < 1e15) {
      return Long.toString((long) value);
    }
    return BigDecimal.valueOf(value).stripTrailingZeros().toPlainString();
  }

  static HttpServer startExporter(final String addr, final NyxV2AuditorMetrics metrics) throws IOException {
    if (addr == null || addr.isBlank() || "0".equals(addr.trim())) {
      return null;
    }
    final String trimmed = addr.trim();
    final int separator = trimmed.lastIndexOf(':');
    if (separator <= 0 || separator == trimmed.length() - 1) {
      throw new IllegalArgumentException("metrics address \"" + addr + "\" invalid (want host:port)");
    }
    String host = trimmed.substring(0, separator);
    if (host.startsWith("[") && host.endsWith("]")) {
      host = host.substring(1, host.length() - 1);
    }
    final int port;
    try {
      port = Integer.parseInt(trimmed.substring(separator + 1));
    } catch (final NumberFormatException e) {
      throw new IllegalArgumentException("metrics address \"" + addr + "\" has an invalid port");
    }
    if (port < 0 || port > 65535) {
      throw new IllegalArgumentException("metrics address \"" + addr + "\" has an invalid port");
    }
    final InetAddress bindAddress;
    try {
      bindAddress = InetAddress.getByName(host);
    } catch (final UnknownHostException e) {
      throw new IllegalArgumentException("metrics address \"" + addr + "\" cannot be resolved");
    }
    if (!bindAddress.isLoopbackAddress()) {
      throw new IllegalArgumentException(
          "metrics address must be loopback (127.0.0.1 / ::1): " + addr);
    }

    final HttpServer server = HttpServer.create(new InetSocketAddress(bindAddress, port), 0);
    server.createContext("/metrics", exchange -> serveMetrics(exchange, metrics));
    server.setExecutor(null);
    server.start();
    return server;
  }

  private static void serveMetrics(final HttpExchange exchange, final NyxV2AuditorMetrics metrics)
      throws IOException {
    if (!"GET".equals(exchange.getRequestMethod())) {
      exchange.getResponseHeaders().set("Allow", "GET");
      exchange.sendResponseHeaders(405, -1);
      exchange.close();
      return;
    }
    if (!"/metrics".equals(exchange.getRequestURI().getPath())) {
      exchange.sendResponseHeaders(404, -1);
      exchange.close();
      return;
    }
    final byte[] body = metrics.renderMetricsText().getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    exchange.getResponseHeaders().set("Cache-Control", "no-store");
    exchange.sendResponseHeaders(200, body.length);
    try (OutputStream out = exchange.getResponseBody()) {
      out.write(body);
    }
  }

}
