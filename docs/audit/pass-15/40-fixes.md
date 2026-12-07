# Pass 15 — improvements

| ID | Issue (file:line) | Failure scenarios | Repair | Evidence |
|---|---|---|---|---|
| P15-01 | `web/src/lib/historyArchiveSignature.ts`, `web/src/lib/deviceLinking.ts`, `web/src/components/LinkDeviceModal.tsx` | The malicious server serves its own `signerSigningKeyV2` + matching signature; the new device doesn't have a comparison key. | Older devices put `k = BLAKE2b-256(signingKeyV2)` in the QR fragment (`#s=…&k=…`). The fragment never goes to the server, so the key served must have the same hash as the pin. | `historyArchiveSignature.test.ts` (pin matches → accept; server key + signature matches but pins differ → reject); `deviceLinking.test.ts` (URL `#k=`, pin parsing, broken form → null). |
| P15-02 | `web/src/lib/linkHistoryImport.ts`, `web/src/lib/historySignerPinStore.ts` (new), `web/src/lib/linkHistoryRetry.ts`, `web/src/pages/LinkDevicePage.tsx` | Retrying import after app restart no longer has pins from fragments; without a pin, the server can present any key on retry. | The pin (public hash, not secret) is stored in `kvStore` BEFORE import, read on retry, and deleted upon success/expiration. Without a pin, a signed archive is REJECTED (fail-closed). | `linkHistoryRetry.test.ts` (7 tests still passed); `tsc` web exit 0. |
| P15-03 | `docs/40` §40.10.1 | The document calls the residual "server can exchange signing keys" and anker KT plan. | Rewritten: QR pin closes swap; explained why KT is not used (identity has been rotated during approval, API only presents the latest value). | Document review. |

## Decision record

Previous recommendations (compare with KT if available) **not** used:
At the time of import, the account KT entry already contains the new device key as a result of approval,
so the comparison cannot prove the key to the old device. QR pins are
existing off-path channel, does not depend on KT, and closes the class
this attack completely. No product decisions are left behind.

## Final verdict (2026-12-03): keep QR pins, no KT history API

Referensi Signal (`~/signal/key-transparency-server`,
`tree/transparency/transparency.go`) check: `Tree.Search` always wears
`t.prefixTree.Search(t.latest.TreeSize, …)` and `latestUpdatePosition`;
`Consistency.last` only affects proof consistency towards the latest head,
not a returned value. So the existing `/search` API just proves it
LATEST value — indeed there is no history endpoint in the upstream.

Adding a history API in our copy (`server/kt-query/v2/transparency`) is possible
technically (prefix tree accepts `treeSize`), but needs a new endpoint,
WASM verifier support for historical heads, pre-approve tree size determination,
and a second KT read path — while its security value for this threat is zero at
over QR pin: an attacker who can create a QR with a fake key is a device
old ones that have been mastered (and already hold the entire history), while the server
still can't fake the pin or proof of KT.

Owner chooses **keep QR pin**. No further code changes.

## Still open

- E2E `deviceLinking.spec.ts` not yet executed (requires stack + R2).
- If the old device does not have ML-DSA V2 key, QR does not load `k` and
  signed archive rejected (intentional behavior: without V2 key archive indeed
  cannot be sent).
