/*
 * Copyright 2024 Signal Messenger, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Forked for NYX KT v2 (see NOTICE §4): CLI/runner for the auditor using the
 * upstream condensed-tree verification classes, ML-DSA-65 signatures, and
 * the NYX v2 plaintext gRPC API plus x-nyx-auditor-name metadata.
 */

package org.signal.keytransparency.audit;

import com.google.protobuf.ByteString;
import com.sun.net.httpserver.HttpServer;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.Metadata;
import io.grpc.stub.MetadataUtils;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.bouncycastle.crypto.params.MLDSAPrivateKeyParameters;
import org.signal.keytransparency.audit.client.AuditRequest;
import org.signal.keytransparency.audit.client.AuditResponse;
import org.signal.keytransparency.audit.client.AuditorTreeHead;
import org.signal.keytransparency.audit.client.KeyTransparencyAuditorServiceGrpc;
import org.signal.keytransparency.audit.client.TreeSizeResponse;
import org.signal.keytransparency.audit.storage.AuditorState;
import com.google.protobuf.Empty;

public final class NyxV2AuditorMain {
  private static final int MAX_BATCH_SIZE = 1000;
  private static final Metadata.Key<String> AUDITOR_NAME_KEY =
      Metadata.Key.of("x-nyx-auditor-name", Metadata.ASCII_STRING_MARSHALLER);

  private NyxV2AuditorMain() {}

  static void log(final String message) {
    System.err.printf("[kt-auditor-java-v2] %s %s%n", Instant.now(), message);
  }

  public static void main(final String[] args) {
    final Options options;
    try {
      options = parseOptions(args);
    } catch (final IllegalArgumentException e) {
      System.err.println("❌ " + e.getMessage());
      printUsage();
      System.exit(2);
      return;
    }

    try {
      run(options);
    } catch (final Exception e) {
      System.err.println("❌ " + e.getMessage());
      System.exit(1);
    }
  }

  private static void run(final Options options) throws Exception {
    final MLDSAPrivateKeyParameters privateKey = MlDsa.loadPrivateKey(options.keyFile);
    final byte[] publicKey = MlDsa.publicKey(privateKey);

    if (options.printPublicKey) {
      final String hex = MlDsa.toHex(publicKey);
      System.out.println(hex);
      System.out.println("api.auditors:");
      System.out.println("  " + options.name + ": " + hex);
      return;
    }

    final ConfigClient.PublicConfig config = ConfigClient.fetch(options.readUrl, options.name, publicKey);
    log("config=mode=" + config.mode() + " auditors=" + config.auditorKeys().size()
        + " auditor=" + options.name + " logSigningKey=" + MlDsa.shortHex(config.logSigningKey()));

    // gRPC 1.86 falls back to the unix resolver for a bare host:port target (which
    // netty-shaded rejects); force DNS explicitly for host/IP:port targets.
    final String target = options.auditorAddr.contains("://")
        ? options.auditorAddr
        : "dns:///" + options.auditorAddr;
    final ManagedChannel channel = ManagedChannelBuilder.forTarget(target)
        .usePlaintext()
        .maxInboundMessageSize(64 * 1024 * 1024)
        .build();
    try {
      final Metadata metadata = new Metadata();
      metadata.put(AUDITOR_NAME_KEY, options.name);
      final KeyTransparencyAuditorServiceGrpc.KeyTransparencyAuditorServiceBlockingStub stub =
          KeyTransparencyAuditorServiceGrpc.newBlockingStub(channel)
              .withInterceptors(MetadataUtils.newAttachHeadersInterceptor(metadata));

      if (options.check) {
        final TreeSizeResponse response = stub.withDeadlineAfter(15, TimeUnit.SECONDS)
            .treeSize(Empty.getDefaultInstance());
        System.out.printf("OK kt-auditor-java-v2 mode=3 auditor=%s treeSize=%d%n",
            options.name, response.getTreeSize());
        return;
      }

      final FileStateStore store = new FileStateStore(options.stateFile, privateKey);
      final NyxV2AuditorMetrics metrics = new NyxV2AuditorMetrics();
      final Auditor auditor = new Auditor(
          options.name, privateKey, config, stub, store,
          options.batchSize, options.interval, options.signatureInterval, options.signaturePageSize,
          metrics);
      auditor.loadState();

      if (options.once) {
        final int processed = auditor.runOnce(true);
        System.out.printf("OK kt-auditor-java-v2 once updates=%d treeSize=%d state=%s%n",
            processed, auditor.totalUpdatesProcessed, options.stateFile);
        return;
      }

      final HttpServer metricsServer = NyxV2AuditorMetrics.startExporter(options.metricsAddr, metrics);
      if (metricsServer == null) {
        log("metrics: disabled (address \"" + options.metricsAddr + "\")");
      } else {
        log("metrics: http://" + metricsServer.getAddress() + "/metrics (loopback)");
      }

      final AtomicBoolean stopped = new AtomicBoolean(false);
      Runtime.getRuntime().addShutdownHook(new Thread(() -> stopped.set(true), "kt-auditor-java-v2-shutdown"));
      try {
        auditor.runLoop(stopped);
      } finally {
        if (metricsServer != null) {
          metricsServer.stop(0);
        }
      }
    } finally {
      channel.shutdownNow();
      channel.awaitTermination(5, TimeUnit.SECONDS);
    }
  }

  private static Options parseOptions(final String[] args) {
    final Options options = new Options();
    options.name = env("NYX_KT_V2_AUDITOR_NAME", "");
    options.keyFile = env("NYX_KT_V2_AUDITOR_KEY_FILE", "");
    options.stateFile = env("NYX_KT_V2_AUDITOR_STATE_FILE", "/var/lib/nyx/kt-auditor-v2-java/state.pb");
    options.readUrl = env("NYX_KT_V2_QUERY_URL", "http://127.0.0.1:8089");
    options.auditorAddr = env("NYX_KT_V2_AUDITOR_ADDR", "127.0.0.1:8087");
    options.metricsAddr = env("NYX_KT_V2_AUDITOR_METRICS_ADDR", "127.0.0.1:9469");
    options.batchSize = envLong("NYX_KT_V2_AUDITOR_BATCH_SIZE", MAX_BATCH_SIZE);
    options.interval = parseDuration(env("NYX_KT_V2_AUDITOR_INTERVAL", "1m"), "interval");
    options.signatureInterval = parseDuration(env("NYX_KT_V2_AUDITOR_SIGNATURE_INTERVAL", "1h"), "signature-interval");
    options.signaturePageSize = envLong("NYX_KT_V2_AUDITOR_SIGNATURE_PAGE_SIZE", 1_000_000L);

    for (int index = 0; index < args.length; index++) {
      final String raw = args[index];
      if ("-h".equals(raw) || "--help".equals(raw) || "-help".equals(raw)) {
        printUsage();
        System.exit(0);
      }
      String name = raw;
      String inlineValue = null;
      final int equals = raw.indexOf('=');
      if (equals > 0) {
        name = raw.substring(0, equals);
        inlineValue = raw.substring(equals + 1);
      }
      if (name.startsWith("-")) {
        name = name.substring(1);
        if (name.startsWith("-")) {
          name = name.substring(1);
        }
      }

      switch (name) {
        case "name" -> options.name = value(args, index, inlineValue);
        case "key-file" -> options.keyFile = value(args, index, inlineValue);
        case "state-file" -> options.stateFile = value(args, index, inlineValue);
        case "read-url" -> options.readUrl = value(args, index, inlineValue);
        case "auditor-addr" -> options.auditorAddr = value(args, index, inlineValue);
        case "metrics-addr" -> options.metricsAddr = value(args, index, inlineValue);
        case "batch-size" -> options.batchSize = parseLong(value(args, index, inlineValue), "batch-size");
        case "interval" -> options.interval = parseDuration(value(args, index, inlineValue), "interval");
        case "signature-interval" -> options.signatureInterval = parseDuration(value(args, index, inlineValue), "signature-interval");
        case "signature-page-size" -> options.signaturePageSize = parseLong(value(args, index, inlineValue), "signature-page-size");
        case "once" -> options.once = parseBooleanFlag(inlineValue);
        case "check" -> options.check = parseBooleanFlag(inlineValue);
        case "print-public-key" -> options.printPublicKey = parseBooleanFlag(inlineValue);
        default -> throw new IllegalArgumentException("unknown flag: " + raw);
      }
      if (equals > 0 && !name.equals("once") && !name.equals("check") && !name.equals("print-public-key")) {
        // value was inline; consume nothing
      } else if (equals < 0 && !name.equals("once") && !name.equals("check") && !name.equals("print-public-key")) {
        index++;
      }
    }

    if (options.name == null || options.name.isBlank()) {
      throw new IllegalArgumentException("flag -name is required (auditor name in `api.auditors`)");
    }
    if (options.keyFile == null || options.keyFile.isBlank()) {
      throw new IllegalArgumentException("flag -key-file is required (auditor ML-DSA-65 seed)");
    }
    if ((options.stateFile == null || options.stateFile.isBlank()) && !options.check && !options.printPublicKey) {
      throw new IllegalArgumentException("flag -state-file is required");
    }
    if (options.batchSize == 0 || options.batchSize > MAX_BATCH_SIZE) {
      throw new IllegalArgumentException("batch size must be 1.." + MAX_BATCH_SIZE + ", got " + options.batchSize);
    }
    if (options.interval == null || options.interval.isZero() || options.interval.isNegative()) {
      throw new IllegalArgumentException("audit interval must be greater than 0");
    }
    return options;
  }

  private static String value(final String[] args, final int index, final String inline) {
    if (inline != null) {
      return inline;
    }
    if (index + 1 >= args.length) {
      throw new IllegalArgumentException("flag " + args[index] + " needs a value");
    }
    return args[index + 1];
  }

  private static boolean parseBooleanFlag(final String inline) {
    if (inline == null) {
      return true;
    }
    return switch (inline.toLowerCase(Locale.ROOT)) {
      case "true", "1" -> true;
      case "false", "0" -> false;
      default -> throw new IllegalArgumentException("invalid boolean value: " + inline);
    };
  }

  private static long parseLong(final String raw, final String name) {
    try {
      return Long.parseLong(raw);
    } catch (final NumberFormatException e) {
      throw new IllegalArgumentException(name + " is not a number: " + raw);
    }
  }

  static Duration parseDuration(final String raw, final String name) {
    final String value = raw.trim().toLowerCase(Locale.ROOT);
    if (value.equals("0")) {
      return Duration.ZERO;
    }
    long multiplier;
    String number;
    if (value.endsWith("ms")) {
      multiplier = 1;
      number = value.substring(0, value.length() - 2);
    } else if (value.endsWith("s")) {
      multiplier = 1000;
      number = value.substring(0, value.length() - 1);
    } else if (value.endsWith("m")) {
      multiplier = 60_000;
      number = value.substring(0, value.length() - 1);
    } else if (value.endsWith("h")) {
      multiplier = 3_600_000;
      number = value.substring(0, value.length() - 1);
    } else {
      multiplier = 1_000;
      number = value;
    }
    final long amount;
    try {
      amount = Long.parseLong(number);
    } catch (final NumberFormatException e) {
      throw new IllegalArgumentException(name + " is not a duration (use e.g. 500ms, 30s, 1m, 1h): " + raw);
    }
    if (amount < 0) {
      throw new IllegalArgumentException(name + " must not be negative");
    }
    return Duration.ofMillis(amount * multiplier);
  }

  private static String env(final String name, final String fallback) {
    final String value = System.getenv(name);
    return value == null || value.isBlank() ? fallback : value;
  }

  private static long envLong(final String name, final long fallback) {
    final String value = System.getenv(name);
    if (value == null || value.isBlank()) {
      return fallback;
    }
    return parseLong(value, name);
  }

  private static void printUsage() {
    System.err.print("""
        kt-auditor-java-v2 — third-party auditor (ML-DSA-65) for the NYX KT v2 log

          kt-auditor-java-v2 -name <name> -key-file <file> [-state-file <file>]
                            [-read-url http://127.0.0.1:8089] [-auditor-addr 127.0.0.1:8087]
                            [-metrics-addr 127.0.0.1:9469]
                            [-batch-size 1000] [-interval 1m] [-signature-interval 1h]
                            [-signature-page-size 1000000] [-once] [-check] [-print-public-key]

        Every flag can also come from env: NYX_KT_V2_AUDITOR_NAME, NYX_KT_V2_AUDITOR_KEY_FILE,
        NYX_KT_V2_AUDITOR_STATE_FILE, NYX_KT_V2_QUERY_URL, NYX_KT_V2_AUDITOR_ADDR,
        NYX_KT_V2_AUDITOR_METRICS_ADDR, NYX_KT_V2_AUDITOR_BATCH_SIZE, NYX_KT_V2_AUDITOR_INTERVAL,
        NYX_KT_V2_AUDITOR_SIGNATURE_INTERVAL, NYX_KT_V2_AUDITOR_SIGNATURE_PAGE_SIZE.

        Exits with status != 0 if the service config is not mode 3, the auditor key is
        not registered in the config, or an update cannot be verified.
        """);
  }

  static final class Options {
    String name;
    String keyFile;
    String stateFile;
    String readUrl;
    String auditorAddr;
    String metricsAddr;
    long batchSize;
    Duration interval;
    Duration signatureInterval;
    long signaturePageSize;
    boolean once;
    boolean check;
    boolean printPublicKey;
  }

  static final class Auditor {
    private final String name;
    private final MLDSAPrivateKeyParameters privateKey;
    private final ConfigClient.PublicConfig config;
    private final KeyTransparencyAuditorServiceGrpc.KeyTransparencyAuditorServiceBlockingStub client;
    private final FileStateStore store;
    private final NyxV2AuditorMetrics metrics;
    private final long batchSize;
    private final Duration interval;
    private final Duration signatureInterval;
    private final long signaturePageSize;

    private CondensedPrefixTree prefixTree;
    private CondensedLogTree logTree;
    long totalUpdatesProcessed;
    private Instant lastHeadSent;
    private long updatesSinceHead;

    Auditor(
        final String name,
        final MLDSAPrivateKeyParameters privateKey,
        final ConfigClient.PublicConfig config,
        final KeyTransparencyAuditorServiceGrpc.KeyTransparencyAuditorServiceBlockingStub client,
        final FileStateStore store,
        final long batchSize,
        final Duration interval,
        final Duration signatureInterval,
        final long signaturePageSize,
        final NyxV2AuditorMetrics metrics) {
      this.name = name;
      this.metrics = metrics;
      this.privateKey = privateKey;
      this.config = config;
      this.client = client;
      this.store = store;
      this.batchSize = batchSize;
      this.interval = interval;
      this.signatureInterval = signatureInterval;
      this.signaturePageSize = signaturePageSize;
      this.lastHeadSent = Instant.now();
    }

    void loadState() throws IOException {
      final AuditorState saved = store.load();
      if (saved == null) {
        prefixTree = new CondensedPrefixTree();
        logTree = new CondensedLogTree();
        totalUpdatesProcessed = 0;
        lastHeadSent = Instant.now();
        log("state: no saved state yet — starting from an empty tree");
        return;
      }
      final List<LogTreeNode> nodes = FileStateStore.toAuditNodes(saved);
      logTree = new CondensedLogTree(nodes, saved.getTotalUpdatesProcessed());
      prefixTree = new CondensedPrefixTree(saved.getCurrentPrefixTreeRootHash().toByteArray());
      totalUpdatesProcessed = saved.getTotalUpdatesProcessed();
      metrics.setTreeSize(totalUpdatesProcessed);
      lastHeadSent = Instant.now();
      updatesSinceHead = 0;
      log("state: restored treeSize=" + totalUpdatesProcessed
          + " rootPrefix=" + MlDsa.shortHex(saved.getCurrentPrefixTreeRootHash().toByteArray())
          + " nodes=" + nodes.size());
    }

    int runOnce(final boolean forceHead) throws Exception {
      int processed = 0;
      while (true) {
        final AuditResponse response;
        try {
          response = client.withDeadlineAfter(60, TimeUnit.SECONDS)
              .audit(AuditRequest.newBuilder()
                  .setStart(totalUpdatesProcessed)
                  .setLimit(batchSize)
                  .build());
        } catch (final Exception e) {
          throw new IOException("Audit(start=" + totalUpdatesProcessed + "): " + e.getMessage(), e);
        }

        final List<org.signal.keytransparency.audit.client.AuditorUpdate> updates = response.getUpdatesList();
        for (final org.signal.keytransparency.audit.client.AuditorUpdate raw : updates) {
          applyUpdate(raw);
          processed++;
          if (!forceHead) {
            maybeSendHead();
          }
        }

        if (!response.getMore()) {
          break;
        }
        if (updates.isEmpty()) {
          throw new IOException("log service answered more=true with zero updates");
        }
      }

      if (forceHead) {
        sendHead();
      } else {
        maybeSendHead();
      }
      return processed;
    }

    private void applyUpdate(final org.signal.keytransparency.audit.client.AuditorUpdate raw) throws InvalidProofException {
      final AuditorUpdate update;
      try {
        update = fromProto(raw);
      } catch (final RuntimeException e) {
        throw new InvalidProofException("invalid audit update: " + e.getMessage());
      }

      final long position = totalUpdatesProcessed;
      try {
        prefixTree.applyUpdate(update, position);
      } catch (final InvalidProofException e) {
        throw new InvalidProofException("update ke-" + position + " (" + update + "): " + e.getMessage());
      } catch (final RuntimeException e) {
        throw new InvalidProofException("update ke-" + position + " (" + update + "): " + e.getMessage());
      }
      final byte[] prefixRoot = prefixTree.getRootHash()
          .orElseThrow(() -> new IllegalStateException("prefix tree root missing after update " + position));
      if (prefixRoot.length != 32) {
        throw new IllegalStateException("update " + position + ": prefix tree root is not 32 bytes after verification");
      }
      try {
        logTree.addLeafNode(update.commitment(), prefixRoot, position);
      } catch (final RuntimeException e) {
        throw new InvalidProofException("update ke-" + position + ": " + e.getMessage());
      }

      totalUpdatesProcessed++;
      updatesSinceHead++;
      metrics.incrementUpdatesVerified(totalUpdatesProcessed);
    }

    private static AuditorUpdate fromProto(final org.signal.keytransparency.audit.client.AuditorUpdate raw) {
      if (raw == null) {
        throw new IllegalArgumentException("audit update is empty");
      }
      final List<byte[]> copath = new ArrayList<>();
      final AuditorProof proof;
      switch (raw.getProof().getProofCase()) {
        case NEW_TREE -> proof = new NewTreeProof();
        case DIFFERENT_KEY -> {
          final org.signal.keytransparency.audit.client.AuditorProof.DifferentKey differentKey = raw.getProof().getDifferentKey();
          for (final ByteString hash : differentKey.getCopathList()) {
            copath.add(hash.toByteArray());
          }
          proof = new DifferentKeyProof(differentKey.getOldSeed().toByteArray(), copath);
        }
        case SAME_KEY -> {
          final org.signal.keytransparency.audit.client.AuditorProof.SameKey sameKey = raw.getProof().getSameKey();
          for (final ByteString hash : sameKey.getCopathList()) {
            copath.add(hash.toByteArray());
          }
          proof = new SameKeyProof(sameKey.getCounter(), sameKey.getPosition(), copath);
        }
        default -> throw new IllegalArgumentException("unknown proof type (maybe the proof is empty)");
      }
      final AuditorUpdate update = new AuditorUpdate(
          raw.getReal(),
          raw.getIndex().toByteArray(),
          raw.getSeed().toByteArray(),
          raw.getCommitment().toByteArray(),
          proof);
      if (update.commitmentIndex().length != 32) {
        throw new IllegalArgumentException("commitment index must be 32 bytes, got " + update.commitmentIndex().length);
      }
      if (update.standInHashSeed().length != 16) {
        throw new IllegalArgumentException("stand-in hash seed must be 16 bytes, got " + update.standInHashSeed().length);
      }
      if (update.commitment().length != 32) {
        throw new IllegalArgumentException("commitment must be 32 bytes, got " + update.commitment().length);
      }
      if (proof instanceof DifferentKeyProof differentKey && differentKey.oldStandInHashSeed().length != 16) {
        throw new IllegalArgumentException("differentKey old seed proof must be 16 bytes, got "
            + differentKey.oldStandInHashSeed().length);
      }
      if (!update.isRealUpdate() && (proof instanceof NewTreeProof || proof instanceof SameKeyProof)) {
        throw new IllegalArgumentException("fake update cannot use this proof type");
      }
      return update;
    }

    private void maybeSendHead() throws Exception {
      if (Instant.now().isBefore(lastHeadSent.plus(signatureInterval)) && updatesSinceHead < signaturePageSize) {
        return;
      }
      sendHead();
    }

    private void sendHead() throws Exception {
      if (totalUpdatesProcessed == 0) {
        log("cannot send the tree head yet: no verified update");
        return;
      }
      final byte[] root = logTree.getRootHash();
      final long timestamp = System.currentTimeMillis();
      final byte[] tbs = MlDsa.treeHeadTbs(
          config.logSigningKey(), config.ownAuditorKey(), totalUpdatesProcessed, timestamp, root);
      final byte[] signature = MlDsa.sign(privateKey, tbs, MlDsa.AUDITOR_CONTEXT);
      final AuditorTreeHead head = AuditorTreeHead.newBuilder()
          .setTreeSize(totalUpdatesProcessed)
          .setTimestamp(timestamp)
          .setSignature(ByteString.copyFrom(signature))
          .build();
      try {
        client.withDeadlineAfter(60, TimeUnit.SECONDS).setAuditorHead(head);
      } catch (final Exception e) {
        metrics.recordHeadSent(System.currentTimeMillis(), "error", 0);
        throw new IOException("SetAuditorHead(treeSize=" + totalUpdatesProcessed + "): " + e.getMessage(), e);
      }
      metrics.recordHeadSent(System.currentTimeMillis(), "ok", totalUpdatesProcessed);

      try {
        store.store(totalUpdatesProcessed, root, logTree.getNodes());
      } catch (final IOException e) {
        throw new IOException("save state after tree head accepted: " + e.getMessage(), e);
      }
      lastHeadSent = Instant.now();
      updatesSinceHead = 0;
      log("tree head SENT treeSize=" + totalUpdatesProcessed + " timestamp=" + timestamp
          + " root=" + MlDsa.shortHex(root) + " (tbs length=" + tbs.length + ")");
    }

    void runLoop(final AtomicBoolean stopped) {
      log("auditor \"" + name + "\" active — initial treeSize=" + totalUpdatesProcessed
          + " batch=" + batchSize + " interval=" + interval + " sign-cadence=" + signatureInterval);
      while (!stopped.get()) {
        try {
          final int processed = runOnce(false);
          metrics.recordRound(System.currentTimeMillis(), "ok");
          if (processed > 0) {
            log("audit round complete: " + processed + " updates verified, treeSize=" + totalUpdatesProcessed);
          }
        } catch (final InvalidProofException e) {
          metrics.recordRound(System.currentTimeMillis(), "inconsistent");
          log("INCONSISTENT — tree head not sent: " + e.getMessage());
        } catch (final Exception e) {
          if (stopped.get() || Thread.currentThread().isInterrupted()) {
            break;
          }
          metrics.recordRound(System.currentTimeMillis(), "error");
          log("audit round failed (tree head not sent): " + e.getMessage());
        }
        final long sleepMillis = interval.toMillis();
        final long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(sleepMillis);
        while (!stopped.get() && System.nanoTime() < deadline) {
          try {
            final long remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
            if (remaining <= 0) {
              break;
            }
            Thread.sleep(Math.min(remaining, 250));
          } catch (final InterruptedException e) {
            Thread.currentThread().interrupt();
            stopped.set(true);
          }
        }
      }
      log("auditor stopped (signal)");
    }
  }
}
