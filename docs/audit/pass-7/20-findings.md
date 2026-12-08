# Pass 7 — New discoveries

Pass findings 1–6 were not repeated; see `10-delta.md` §A–B. All findings below
comes from the client's KT module which is read on this pass.

---

## N7-01 (Medium, high confidence) — KT queries leak verified contacts to the server

**Concise.** Each contact verification sends **search key for that contact** to
NYX server itself, as a GET parameter on the same origin, via `api()`
cookies — not via OHTTP/PIR:

```ts
// web/src/lib/ktBundleProof.ts:351-362
async function defaultFetchProof(query: KtProofQuery): Promise<KtProof> {
  const params = new URLSearchParams({ hash: bytesToBase64Url(query.searchKey.subarray(1)) });
  if (query.last !== undefined) params.set('last', String(query.last));
  …
  const response = await api<{ … }>(`/api/keys/kt/search?${params.toString()}`);
```

`searchKey = 0x75 || Argon2id(username)` (`ktBundleProof.ts:214-222`,
`ktSubject.ts` line 6), so `hash` in the URL **is** contact `usernameHash`.
`/api/keys/kt/*` forwarded the server to `KT_QUERY_URL`, but the request has already been made
passes through the NYX server first (and the URL can be recorded in the log/proxy).

**Impact.** The server (or anyone reading the access log/query) learns, per
verify: "this session checks contacts with username-hash X". Network
The request **reconstructs the social graph** — exactly what privacy claims do
NYX said the server couldn't do it. The server does not need to store messages;
simply log the pair `(sesi/IP, hash)` from the KT query.

**Why isn't it closed yet.** `api()` uses session cookies + CSRF, so it's a request
it is fully authenticated and can be linked to an account. OHTTP only uses lines
group (`VITE_OHTTP_ENABLED`), not for KT. `last` also leaked sizes
tree held by the client.

**Fixed (not breaking for wire format).** The KT route is a natural candidate
for existing packaging: send `GET /api/keys/kt/search` via relay
OHTTP with a scoped token (like `POST /api/pir/query`), or at least move it
hash to **body POST** to avoid logging the URL — it doesn't hide from
server, but removes the log/proxy layer. Full anonymity requires OHTTP/PIR.

**Test caught it.** Unit: injected `defaultFetchProof`/`fetchProof`
must not generate URLs containing raw hashes (e.g. must pass through an adapter
OHTTP); or route contract tests that hash queries are only accepted in the body.

---

## N7-02 (Medium, high confidence) — index lock `ktMonitoring` cancels sealing reason

**Concise.** Proof value in `ktMonitoring` is sealed `ENC1:`, for explicit reasons
"IndexedDB may not store tree head/monitoring data in readable form,
because both reveal which contacts are being monitored” (`db.ts:196-201`). But
**The primary key is plaintext** and actually contains the contact's identity:

```ts
// web/src/lib/db.ts:199-201
 * mengungkap kontak mana yang dimonitor. `searchKeyHex` sengaja plaintext:
 * ia sudah hash 32 byte (tidak reversible), dan ia satu-satunya kunci indeks.
searchKeyHex: string; // PK (hex of search key)
```

```ts
// web/src/lib/ktBundleProof.ts:214-222
* Search key log dari usernameHash base64url 32 byte: `0x75 || hash`.
```

`searchKeyHex` = `75` + `Argon2id(username)` in hex. Argon2id clients use
**public parameters and static salt** (comment register in `auth.ts` section
`usernameHash`: "parameters are public & salt is static"), so "no
reversible" is not the same as "non-enumerable": for a list of candidates
username, the attacker calculates the Argon2id once per candidate and then compares
with existing lines.

**Impact.** Dump IndexedDB **without masterSeed** (e.g. browser profile that
copied, disk backups, malicious extensions) still reveal the set of contacts
user verified — exactly the leaks that are prevented by sealing the tree head.
It costs one Argon2id per candidate, not per row, so the check is cheap to
target.

**Fix.** Make PK = `HMAC(masterSeed-derived key, searchKey)` (hex),
store `searchKey` only in sealed values. Deterministic → fixed lookup
O(1), but a seedless dump can't compare anything. Alternative: PK
random + search index inside sealed value (need to read all rows, no
worth hundreds of contacts).

**Note.** This is not a regression of this pass; the new client's KT module is read for the first time.

---

## N7-03 (Low, high confidence) — document `ktMonitoring` states the module has not been used in production

```ts
// web/src/lib/ktMonitoring.ts:27-30
 * Batas yang jujur: modul ini belum dipanggil dari jalur bundle produksi
 * (`docs/34` §34.6 poin 1) sehingga belum ada state yang terisi di lapangan; …
```

In fact `App.tsx:409-417` imports `startKtMonitorLoop` **and**
`monitorKeyTransparency`, run it 30 seconds after the app is ready and then every 6
hour. `checkBundleAgainstKeyTransparency` also writes state via `saveKtState`.
Same drift pattern as N5-02 (crypto file says feature is off): reviewer
the next time you can skip this entire path.

**Fixed.** Replace paragraph with actual status + reference `App.tsx` and
`docs/34` §34.6 point 2.

---

## N7-04 (UNVERIFIED) — KT state is not scoped per account; the cleaner doesn't have a caller

`clearKtStates()` (`ktMonitoring.ts:274`) and `clearKtConfigPin()`
(`ktConfigPin.ts:144`) **not called anywhere** in `web/src` (grep; only
definition). `nukeProtocol.executeLocalWipe` just calls `clearKtGossip`
(`nukeProtocol.ts:76-77`) then deletes the entire IndexedDB, so a full wipe is safe.
What I haven't proven yet: does **regular logout** (without wipe) delete
`NyxUnifiedDB`.

Otherwise: `loadKtStates()` reads **all** rows without account filters, so
account B on the same device will send account A's contact search key to the service
KT (`runKtMonitorOnce`), and configuration pin A remains valid for B.

**That will make sure.** Run logout → login another account in the browser profile
the same thing, then check the contents of the Dexie table `ktMonitoring`/`ktConfig`. When row
It's been around for a long time, this is a Medium discovery (cross-account leak). When logged out
does delete the DB, just delete those two dead functions or call them both on
logout path as a layered defense.
