/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Forked for NYX KT v2 (see NOTICE §4): signed auditor state stored as an
 * AuditorStateAndSignature protobuf, signed with the auditor's ML-DSA-65 key
 * (empty context, like the Go auditor's state signature).
 */

package org.signal.keytransparency.audit;

import com.google.protobuf.ByteString;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.ArrayList;
import java.util.List;
import org.bouncycastle.crypto.params.MLDSAPrivateKeyParameters;
import org.signal.keytransparency.audit.storage.AuditorState;
import org.signal.keytransparency.audit.storage.AuditorStateAndSignature;

final class FileStateStore {
  private final Path path;
  private final MLDSAPrivateKeyParameters privateKey;
  private final byte[] publicKey;

  FileStateStore(final String path, final MLDSAPrivateKeyParameters privateKey) {
    this.path = Path.of(path);
    this.privateKey = privateKey;
    this.publicKey = MlDsa.publicKey(privateKey);
  }

  /**
   * Returns the saved state, or null when this auditor has no state yet.
   * Throws when the state exists but is malformed, unsigned, or signed by another key.
   */
  AuditorState load() throws IOException {
    if (!Files.exists(path)) {
      return null;
    }
    final byte[] raw = Files.readAllBytes(path);
    final AuditorStateAndSignature envelope;
    try {
      envelope = AuditorStateAndSignature.parseFrom(raw);
    } catch (final Exception e) {
      throw new IOException("parse state " + path + ": " + e.getMessage(), e);
    }
    final byte[] serialized = envelope.getSerializedAuditorState().toByteArray();
    final byte[] signature = envelope.getSignature().toByteArray();
    if (!MlDsa.verify(publicKey, serialized, signature, null)) {
      throw new IOException("state " + path + " signature is not valid — the state was changed or came from another auditor key");
    }
    final AuditorState state;
    try {
      state = AuditorState.parseFrom(serialized);
    } catch (final Exception e) {
      throw new IOException("parse auditor state " + path + ": " + e.getMessage(), e);
    }
    if (state.getTotalUpdatesProcessed() == 0) {
      throw new IOException("saved state claims zero updates — inconsistent with the state existing");
    }
    if (state.getCurrentPrefixTreeRootHash().size() != 32) {
      throw new IOException("root prefix tree state " + state.getCurrentPrefixTreeRootHash().size() + " bytes, want 32");
    }
    for (int index = 0; index < state.getLogTreeNodesCount(); index++) {
      if (state.getLogTreeNodes(index).getHash().size() != 32) {
        throw new IOException("hash of node " + index + ", " + state.getLogTreeNodes(index).getHash().size() + " bytes, want 32");
      }
    }
    return state;
  }

  void store(final long totalUpdatesProcessed, final byte[] prefixTreeRootHash, final List<LogTreeNode> logTreeNodes)
      throws IOException {
    final AuditorState.Builder stateBuilder = AuditorState.newBuilder()
        .setTotalUpdatesProcessed(totalUpdatesProcessed)
        .setCurrentPrefixTreeRootHash(ByteString.copyFrom(prefixTreeRootHash));
    for (final LogTreeNode node : logTreeNodes) {
      stateBuilder.addLogTreeNodes(org.signal.keytransparency.audit.storage.LogTreeNode.newBuilder()
          .setId(node.id())
          .setHash(ByteString.copyFrom(node.hash()))
          .build());
    }
    final byte[] serialized = stateBuilder.build().toByteArray();
    final byte[] signature = MlDsa.sign(privateKey, serialized, null);
    final byte[] envelope = AuditorStateAndSignature.newBuilder()
        .setSerializedAuditorState(ByteString.copyFrom(serialized))
        .setSignature(ByteString.copyFrom(signature))
        .build()
        .toByteArray();

    final Path parent = path.toAbsolutePath().getParent();
    if (parent != null) {
      Files.createDirectories(parent);
    }
    final Path temporary = Files.createTempFile(parent, ".kt-auditor-java-state-", ".tmp");
    try {
      Files.write(temporary, envelope);
      try {
        Files.setPosixFilePermissions(temporary, PosixFilePermissions.fromString("rw-------"));
      } catch (final UnsupportedOperationException ignored) {
        // Best effort on non-POSIX filesystems.
      }
      Files.move(temporary, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    } finally {
      Files.deleteIfExists(temporary);
    }
  }

  static List<LogTreeNode> toAuditNodes(final AuditorState state) {
    final List<LogTreeNode> nodes = new ArrayList<>(state.getLogTreeNodesCount());
    for (final org.signal.keytransparency.audit.storage.LogTreeNode node : state.getLogTreeNodesList()) {
      nodes.add(new LogTreeNode(node.getId(), node.getHash().toByteArray()));
    }
    return nodes;
  }
}
