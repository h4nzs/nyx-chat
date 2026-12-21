/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Forked for NYX KT v2 (see NOTICE §4): fetches the v2 /config JSON, verifies
 * ABI 2 / mode 3, and extracts the ML-DSA-65 log signing key.
 */

package org.signal.keytransparency.audit;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;

final class ConfigClient {
  record PublicConfig(byte[] logSigningKey, List<byte[]> auditorKeys, byte[] ownAuditorKey, int mode) {}

  private static final Duration TIMEOUT = Duration.ofSeconds(15);

  private ConfigClient() {}

  static PublicConfig fetch(final String baseUrl, final String auditorName, final byte[] ownPublicKey) throws IOException {
    final String url = stripTrailingSlash(baseUrl) + "/config";
    final HttpClient client = HttpClient.newBuilder().connectTimeout(TIMEOUT).build();
    final HttpRequest request = HttpRequest.newBuilder(URI.create(url))
        .timeout(TIMEOUT)
        .GET()
        .build();
    final HttpResponse<String> response;
    try {
      response = client.send(request, HttpResponse.BodyHandlers.ofString());
    } catch (final InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IOException("GET /config interrupted", e);
    }
    if (response.statusCode() != 200) {
      final String body = response.body() == null ? "" : response.body().trim();
      final String preview = body.length() > 512 ? body.substring(0, 512) : body;
      throw new IOException("GET /config: status " + response.statusCode() + ": " + preview);
    }

    final JsonNode root;
    try {
      root = new ObjectMapper().readTree(response.body());
    } catch (final IOException e) {
      throw new IOException("GET /config: invalid JSON: " + e.getMessage(), e);
    }

    final int abiVersion = root.path("abiVersion").asInt(-1);
    final String valueFormat = root.path("valueFormat").asText("");
    if (abiVersion != 2 || !"nyx-kt-value-v2".equals(valueFormat)) {
      throw new IOException("service is not a KT v2 log (abiVersion=" + abiVersion
          + " valueFormat=\"" + valueFormat + "\") — point -read-url at nyx-kt-query-v2");
    }
    final int mode = root.path("mode").asInt(-1);
    if (mode != MlDsa.THIRD_PARTY_AUDITING) {
      throw new IOException("service runs in mode " + mode + ", not 3 (ThirdPartyAuditing) — "
          + "add the auditor to `api.auditors` in the log config then restart the service");
    }

    final byte[] logSigningKey = parsePublicKey(root.path("signatureKey").asText(""), "signatureKey");
    final JsonNode auditorKeysNode = root.path("auditorKeys");
    if (!auditorKeysNode.isArray()) {
      throw new IOException("GET /config: auditorKeys is not an array");
    }
    final List<byte[]> auditorKeys = new ArrayList<>();
    byte[] ownKey = null;
    for (int index = 0; index < auditorKeysNode.size(); index++) {
      final byte[] key = parsePublicKey(auditorKeysNode.get(index).asText(""), "auditorKeys[" + index + "]");
      auditorKeys.add(key);
      if (ownKey == null && java.util.Arrays.equals(key, ownPublicKey)) {
        ownKey = key;
      }
    }
    if (ownKey == null) {
      throw new IOException("this auditor public key is not among the " + auditorKeys.size()
          + " keys registered in the log config — check the `api.auditors` entry for \"" + auditorName + "\"");
    }
    return new PublicConfig(logSigningKey, auditorKeys, ownKey, mode);
  }

  private static byte[] parsePublicKey(final String value, final String field) throws IOException {
    final byte[] raw;
    try {
      raw = HexFormat.of().parseHex(value);
    } catch (final IllegalArgumentException e) {
      throw new IOException(field + ": not hex: " + e.getMessage(), e);
    }
    if (raw.length != MlDsa.PUBLIC_KEY_SIZE) {
      throw new IOException(field + ": " + raw.length + " bytes, want " + MlDsa.PUBLIC_KEY_SIZE);
    }
    return raw;
  }

  private static String stripTrailingSlash(final String value) {
    String result = value;
    while (result.endsWith("/")) {
      result = result.substring(0, result.length() - 1);
    }
    return result;
  }
}
