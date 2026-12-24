# kt-auditor-java-v2 — Java fork of the Signal KT auditor for NYX v2

Modified fork of [`signalapp/key-transparency-auditor`](https://github.com/signalapp/key-transparency-auditor)
at pin `34e6c4ac10e79f4b70505a5460817d2a81d29c26` (AGPL-3.0-only; upstream
copyright and SPDX headers retained). See `NOTICE` §4 for the full modification
notes. This directory is **not** vendor code: it is adapted to the NYX KT v2 log
(ML-DSA-65, SHA-256 prefix index, NYX gRPC/HTTP endpoints) and runs as a third
party on the separate `auditor-java` host.

## What changed from upstream

- **Signatures:** ML-DSA-65 through BouncyCastle 1.87 (`MlDsa.java`) instead of
  upstream Ed25519/VRF. Tree-head TBS = the NYX v2 TBS
  (`u16 2 || u8 3 || u16 1952 || log key || u16 1952 || auditor key ||
  u64 tree size || i64 timestampMillis || root[32]`) signed with context
  `NYX-KT-V2-AUDITOR`. State signatures use an empty context.
- **Verification classes copied unmodified:** `CondensedPrefixTree`,
  `CondensedLogTree`, `AuditorUpdate`, `AuditorProof`, `NewTreeProof`,
  `SameKeyProof`, `DifferentKeyProof`, `LogTreeNode`, `InvalidProofException`,
  `util/Sha256MessageDigest`; `storage.proto` is unchanged.
- **Protobuf:** `key_transparency.proto` adds `TreeSize`/`TreeSizeResponse`
  (the `Audit`/`SetAuditorHead` wire shape is unchanged).
- **Transport/config:** `ConfigClient.java` reads `/config`; `NyxV2AuditorMain.java`
  talks plaintext NYX gRPC on `:8087` and sends the auditor name in
  `x-nyx-auditor-name`. No Micronaut; `NyxV2AuditorMetrics.java` exposes the
  same `nyx_kt_auditor_*` Prometheus metrics as the Go auditor on a loopback-only
  `/metrics` listener (default `127.0.0.1:9469`, `0` = off; non-loopback is
  rejected).
- **State:** `FileStateStore.java` stores `AuditorStateAndSignature` (protobuf)
  in `state.pb`, signed by the auditor key. This is a Java-only format; it does
  not read the Go auditor's JSON state.

## Build and test

Requires JDK 21+ (Docker image uses Temurin 27) and network access to Maven
Central the first time.

```bash
cd server/kt-auditor-java-v2
./build.sh test     # JUnit: ML-DSA seed/TBS interop with Go, state round-trip
./build.sh          # shaded jar target/kt-auditor-java-v2-0.1.0.jar
```

The sim builds it with `deploy/sim/Dockerfile.kt-auditor-java`. Systemd unit and
env template for production: `ops/systemd/nyx-kt-auditor-java-v2.service` and
`nyx-kt-auditor-java-v2.env.example` (host `auditor-java`, `10.44.0.7`).

## Run

```bash
java -jar target/kt-auditor-java-v2-0.1.0.jar \
  -name nyx-java-auditor-v2 \
  -key-file /etc/nyx/kt-v2/auditor-java.key \
  -state-file /var/lib/nyx/kt-auditor-java-v2/state.pb \
  -read-url http://10.44.0.3:8089 \
  -auditor-addr 10.44.0.3:8087 \
  -metrics-addr 127.0.0.1:9469
```

Every flag also reads an env var: `NYX_KT_V2_AUDITOR_NAME`,
`NYX_KT_V2_AUDITOR_KEY_FILE`, `NYX_KT_V2_AUDITOR_STATE_FILE`,
`NYX_KT_V2_QUERY_URL`, `NYX_KT_V2_AUDITOR_ADDR`, `NYX_KT_V2_AUDITOR_BATCH_SIZE`,
`NYX_KT_V2_AUDITOR_INTERVAL`, `NYX_KT_V2_AUDITOR_SIGNATURE_INTERVAL`,
`NYX_KT_V2_AUDITOR_SIGNATURE_PAGE_SIZE`, `NYX_KT_V2_AUDITOR_METRICS_ADDR`.
Utility flags: `-once`, `-check`,
`-print-public-key`. The name must be listed in the log's `api.auditors` config
with the matching ML-DSA public key (`nyx-kt-v2-init -second-auditor-name ...` on
the `kt` host).
