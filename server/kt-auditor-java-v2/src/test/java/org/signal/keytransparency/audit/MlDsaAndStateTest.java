/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Tests for the NYX KT v2 fork helpers (ML-DSA-65 keys/TBS and signed state).
 */

package org.signal.keytransparency.audit;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HexFormat;
import java.util.List;
import org.bouncycastle.crypto.params.MLDSAParameters;
import org.bouncycastle.crypto.params.MLDSAPrivateKeyParameters;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class MlDsaAndStateTest {
  private static byte[] seed(final int value) {
    final byte[] seed = new byte[32];
    for (int i = 0; i < seed.length; i++) {
      seed[i] = (byte) (i + 1);
    }
    if (value != 0) {
      for (int i = 0; i < seed.length; i++) {
        seed[i] ^= (byte) value;
      }
    }
    return seed;
  }

  private static byte[] repeat(final int value, final int length) {
    final byte[] out = new byte[length];
    java.util.Arrays.fill(out, (byte) value);
    return out;
  }

  @Test
  void seedDerivesTheSamePublicKeyAsGoMlDsa65() {
    final MLDSAPrivateKeyParameters key = new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed(0));
    final String hex = HexFormat.of().formatHex(MlDsa.publicKey(key));
    assertEquals(1952, MlDsa.publicKey(key).length);
    assertTrue(hex.startsWith("b0ead780af27b7f974532cd85bf3f86010b571826c9faba88183ae27b974630926"));
  }

  @Test
  void treeHeadTbsHasTheNyxV2ShapeAndSignsWithAuditorContext() {
    final MLDSAPrivateKeyParameters auditorKey = new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed(0x55));
    final MLDSAPrivateKeyParameters logKey = new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed(0x66));
    final byte[] root = repeat(0x77, 32);
    final byte[] tbs = MlDsa.treeHeadTbs(
        MlDsa.publicKey(logKey), MlDsa.publicKey(auditorKey), 42, 1700000000000L, root);

    assertEquals(3959, tbs.length);
    assertEquals(0x00, tbs[0]);
    assertEquals(0x02, tbs[1]);
    assertEquals(0x03, tbs[2]);
    assertEquals(0x07, tbs[3]);
    assertEquals((byte) 0xa0, tbs[4]);

    final byte[] signature = MlDsa.sign(auditorKey, tbs, MlDsa.AUDITOR_CONTEXT);
    assertEquals(3309, signature.length);
    assertTrue(MlDsa.verify(MlDsa.publicKey(auditorKey), tbs, signature, MlDsa.AUDITOR_CONTEXT));
    assertFalse(MlDsa.verify(MlDsa.publicKey(auditorKey), tbs, signature, "WRONG-CONTEXT".getBytes(StandardCharsets.UTF_8)));
    assertFalse(MlDsa.verify(MlDsa.publicKey(logKey), tbs, signature, MlDsa.AUDITOR_CONTEXT));
  }

  @Test
  void auditorContextSigIsRejectedWithoutContext() {
    final MLDSAPrivateKeyParameters auditorKey = new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed(0x42));
    final byte[] message = "nyx-auditor-state".getBytes(StandardCharsets.UTF_8);
    final byte[] signature = MlDsa.sign(auditorKey, message, MlDsa.AUDITOR_CONTEXT);
    assertFalse(MlDsa.verify(MlDsa.publicKey(auditorKey), message, signature, null));
  }

  @Test
  void stateStoreRoundTripsAndRejectsTamperedState(@TempDir final Path directory) throws IOException {
    final MLDSAPrivateKeyParameters key = new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed(0x11));
    final Path statePath = directory.resolve("state.pb");
    final FileStateStore store = new FileStateStore(statePath.toString(), key);

    assertNull(store.load());

    final byte[] prefixRoot = repeat(0xab, 32);
    final List<LogTreeNode> nodes = List.of(new LogTreeNode(0, repeat(0x01, 32)), new LogTreeNode(2, repeat(0x02, 32)));
    store.store(2, prefixRoot, nodes);

    final var loaded = store.load();
    assertEquals(2, loaded.getTotalUpdatesProcessed());
    assertArrayEquals(prefixRoot, loaded.getCurrentPrefixTreeRootHash().toByteArray());
    assertEquals(2, loaded.getLogTreeNodesCount());
    assertEquals(0, loaded.getLogTreeNodes(0).getId());
    assertEquals(2, loaded.getLogTreeNodes(1).getId());

    final FileStateStore otherKeyStore = new FileStateStore(statePath.toString(),
        new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed(0x22)));
    final IOException wrongKey = assertThrows(IOException.class, otherKeyStore::load);
    assertTrue(wrongKey.getMessage().contains("signature is not valid"));

    final byte[] raw = Files.readAllBytes(statePath);
    raw[raw.length - 1] ^= 0x01;
    Files.write(statePath, raw);
    assertThrows(IOException.class, store::load);
  }
}
