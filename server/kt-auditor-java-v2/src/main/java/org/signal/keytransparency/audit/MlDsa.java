/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Forked for NYX KT v2 (see NOTICE §4): ML-DSA-65 helpers replace the
 * upstream Ed25519 keys. Signing follows the NYX v2 TBS/context rules.
 */

package org.signal.keytransparency.audit;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.util.HexFormat;
import java.util.Set;
import org.bouncycastle.crypto.CipherParameters;
import org.bouncycastle.crypto.params.MLDSAParameters;
import org.bouncycastle.crypto.params.MLDSAPrivateKeyParameters;
import org.bouncycastle.crypto.params.MLDSAPublicKeyParameters;
import org.bouncycastle.crypto.params.ParametersWithContext;
import org.bouncycastle.crypto.signers.MLDSASigner;

final class MlDsa {
  static final int SEED_SIZE = 32;
  static final int PUBLIC_KEY_SIZE = 1952;
  static final int SIGNATURE_SIZE = 3309;
  static final int THIRD_PARTY_AUDITING = 3;
  static final byte[] AUDITOR_CONTEXT = "NYX-KT-V2-AUDITOR".getBytes(StandardCharsets.UTF_8);

  private MlDsa() {}

  static MLDSAPrivateKeyParameters loadPrivateKey(final String path) throws IOException {
    final Path file = Path.of(path);
    final String raw = Files.readString(file).trim();
    final String hex = raw.startsWith("0x") || raw.startsWith("0X") ? raw.substring(2) : raw;
    final byte[] seed;
    try {
      seed = HexFormat.of().parseHex(hex);
    } catch (final IllegalArgumentException e) {
      throw new IllegalArgumentException("auditor key " + path + " is not hex: " + e.getMessage(), e);
    }
    if (seed.length != SEED_SIZE) {
      throw new IllegalArgumentException("auditor key " + path + " is " + seed.length
          + " bytes, want " + SEED_SIZE + " (ML-DSA-65 seed)");
    }
    try {
      final Set<PosixFilePermission> permissions = Files.getPosixFilePermissions(file);
      if (permissions.contains(PosixFilePermission.GROUP_READ)
          || permissions.contains(PosixFilePermission.GROUP_WRITE)
          || permissions.contains(PosixFilePermission.GROUP_EXECUTE)
          || permissions.contains(PosixFilePermission.OTHERS_READ)
          || permissions.contains(PosixFilePermission.OTHERS_WRITE)
          || permissions.contains(PosixFilePermission.OTHERS_EXECUTE)) {
        NyxV2AuditorMain.log("warning: " + path + " is accessible by group/others — should be 0600");
      }
    } catch (final UnsupportedOperationException ignored) {
      // Non-POSIX filesystem; permission check is best effort.
    }
    return new MLDSAPrivateKeyParameters(MLDSAParameters.ml_dsa_65, seed);
  }

  static byte[] publicKey(final MLDSAPrivateKeyParameters privateKey) {
    return privateKey.getPublicKey();
  }

  static byte[] sign(final MLDSAPrivateKeyParameters privateKey, final byte[] message, final byte[] context) {
    final MLDSASigner signer = new MLDSASigner();
    final CipherParameters parameters = context == null
        ? privateKey
        : new ParametersWithContext(privateKey, context);
    signer.init(true, parameters);
    signer.update(message, 0, message.length);
    try {
      return signer.generateSignature();
    } catch (final Exception e) {
      throw new IllegalStateException("ML-DSA signing failed", e);
    }
  }

  static boolean verify(final byte[] publicKeyBytes, final byte[] message, final byte[] signature, final byte[] context) {
    if (publicKeyBytes == null || publicKeyBytes.length != PUBLIC_KEY_SIZE
        || signature == null || signature.length != SIGNATURE_SIZE) {
      return false;
    }
    final MLDSASigner verifier = new MLDSASigner();
    final CipherParameters parameters = context == null
        ? new MLDSAPublicKeyParameters(MLDSAParameters.ml_dsa_65, publicKeyBytes)
        : new ParametersWithContext(new MLDSAPublicKeyParameters(MLDSAParameters.ml_dsa_65, publicKeyBytes), context);
    verifier.init(false, parameters);
    verifier.update(message, 0, message.length);
    return verifier.verifySignature(signature);
  }

  /**
   * The bytes signed by an auditor tree head (NYX KT v2, mode 3):
   * ciphersuite u16 || mode u8 || u16 || log public key || u16 || auditor public key
   * || treeSize u64 || timestamp i64 || root[32].
   */
  static byte[] treeHeadTbs(
      final byte[] logPublicKey,
      final byte[] auditorPublicKey,
      final long treeSize,
      final long timestampMillis,
      final byte[] root) {
    if (logPublicKey == null || logPublicKey.length != PUBLIC_KEY_SIZE) {
      throw new IllegalArgumentException("signature key has wrong size");
    }
    if (auditorPublicKey == null || auditorPublicKey.length != PUBLIC_KEY_SIZE) {
      throw new IllegalArgumentException("auditor public key has wrong size");
    }
    if (root == null || root.length != 32) {
      throw new IllegalArgumentException("root is wrong length");
    }
    final java.nio.ByteBuffer buffer = java.nio.ByteBuffer.allocate(2 + 1 + 2 + PUBLIC_KEY_SIZE + 2 + PUBLIC_KEY_SIZE + 8 + 8 + 32);
    buffer.putShort((short) 0x0002);
    buffer.put((byte) THIRD_PARTY_AUDITING);
    buffer.putShort((short) logPublicKey.length);
    buffer.put(logPublicKey);
    buffer.putShort((short) auditorPublicKey.length);
    buffer.put(auditorPublicKey);
    buffer.putLong(treeSize);
    buffer.putLong(timestampMillis);
    buffer.put(root);
    return buffer.array();
  }

  static String toHex(final byte[] bytes) {
    return HexFormat.of().formatHex(bytes);
  }

  static String shortHex(final byte[] bytes) {
    final String hex = toHex(bytes);
    return hex.length() <= 24 ? hex : hex.substring(0, 24) + "…";
  }
}
