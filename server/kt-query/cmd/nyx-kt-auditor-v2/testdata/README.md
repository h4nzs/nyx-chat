# testdata — auditor vector (fixture, not NYX code)

`katie_test_vectors.pb` is copied **as is** from the reference auditor implementation
Signal:

- repo: `github.com/signalapp/keytransparency-auditor`
- file: `src/test/resources/org/signal/keytransparency/audit/katie_test_vectors.pb`
- SHA-256: `c97e0e93eaf0b8c6377da1108b96b886a85e31bf97a8c8917ba3f2ca334d6ecb`
- license: AGPL-3.0 (`LICENSE.key-transparency-auditor` in this directory)

Its contents are the message protobuf `TestVectors` (proto: `src/test/proto/test_vector.proto`,
dependency `kt.AuditorUpdate` of `key-transparency-server`) is generated
`cmd/generate-auditing-test-vectors` in repo `key-transparency-server`:

- `should_fail` — five sets of updates that auditors **should** reject
  (`newTree` is not the first proof, `newTree` is for a non-empty tree,
  `differentKey`/`sameKey` does not match old root, `sameKey` for fake updates);
- `should_succeed` — ten sequential updates + expected root hash of log tree
  **after each update**;
- `signature` — auditor key (PKCS#8), deployment mode, service public key
  (signature + VRF), tree size, timestamp, root, `signature_input`, and signature.

`vectors_test.go` verifies the Go port in the parent directory of this file:
port accepted on `should_succeed` (including the root hash of each step), rejected on
the fifth is `should_fail`, and its tree head signatures match byte-for-byte.

This file is **not** used at runtime; it's just a test fixture.
