# Root device attestation (WS-H)

This document answers one operational question: **how is the attestation chain
from real hardware can pass verification** without turning off checks
rantai (`ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=off`, default).

## Why `x5c` is not enough

Attestation WebAuthn `direct` send `attStmt.x5c` — list of DER certificates
**leaf → top**. The form in which real devices are sent varies:

| Authenticator | `fmt` | Common `x5c` contents |
|---|---|---|
| Android Key Attestation | `android-key` | leaf + intermediate (+ Google root on some devices) |
| Windows Hello / TPM 2.0 | `tpm` | leaf AIK + intermediate; Microsoft root usually **doesn't** participate |
| YubiKey (PIV/FIDO2) | `packed` | leaf + intermediate Yubico; root does not participate |
| Apple platform (Secure Enclave) | `apple` | leaf + intermediate; Apple root opt-out |
| Chromium virtual authenticator (DEV) | `packed` | **one** self-signed certificate (`CN=Chromium Batch Certificate`) |

Therefore NYX verification has two levels:

1. **Internal check** — each certificate is signed certificate in
   above, it still applies, leaf is not a CA, and leaf carries the appropriate attributes
   (`TPM` is also mandatory EKU AIK `2.23.133.8.3`).
2. **Anchor** — the chain must end at something the operator believes:
   - **pinned root** (`ABUSE_ATTESTATION_ROOTS_FILE`), ok root is also pinned
     `x5c` or not (path established with root public key), or
   - **exact pinned fingerprint** (`ABUSE_ATTESTATION_ROOTS`) for root
     participating in `x5c`, or a single self-signed certificate (e.g. authenticator
     virtual Chrome in dev environment).

Without pins, only chains that **include a self-signed root** pass
(`anchoredBy: self-signed`). That proves internal consistency, **not**
vendor identity: anyone can create their own root. For production, fill
root bundle.

## Create a root bundle

Toolkit (no dependencies): `scripts/attestation-roots.mjs`.

```bash
# 1. View the contents of the certificate (PEM or DER) + SHA-256 fingerprint
node scripts/attestation-roots.mjs inspect vendor-root.pem

# 2. Refresh bundle from vendor source (download + VERIFY + filter):
node scripts/attestation-roots.mjs refresh --out /etc/nyx/attestation-roots.pem

# 3. Check the health of existing bundles (nextUpdate, expired root,
#    sha256 vs metadata). --strict = exit 2 if there is a warning (for cron).
node scripts/attestation-roots.mjs check --bundle /etc/nyx/attestation-roots.pem

# 4. Point the server to the file
#    ABUSE_ATTESTATION_ROOTS_FILE=/etc/nyx/attestation-roots.pem
```

`refresh` downloads three sources by default (`--sources mds,android,apple`):

| Source | URL | Verified |
|---|---|---|
| FIDO MDS | `https://mds.fidoalliance.org/` | JWS (RS256/ES256) with leaf key `x5c`; each link of the chain; validity period; leaf identity `CN=mds.fidoalliance.org`; TOFU fingerprint chain pin in metadata |
| Android | `https://android.googleapis.com/attestation/root` | PEM/JSON from official TLS; CA + validity period |
| Apple WebAuthn | `https://www.apple.com/certificateauthority/Apple_WebAuthn_Root_CA.pem` | PEM from official TLS; CA + validity period |

Filters used (and noted per source in metadata): **CA only**
(`basicConstraints=CA:TRUE`), **only valid** (`--keep-expired`
to force), **dedup per SHA-256**, and the entire root of the MDS entry is stateful
`REVOKED`, `ATTESTATION_KEY_COMPROMISE`, `USER_KEY_REMOTE_COMPROMISE`,
`USER_KEY_PHYSICAL_COMPROMISE`, or `USER_VERIFICATION_BYPASS` is discarded. Root
expired/non-CA discarded because both couldn't build the path —
saving it only makes the bundle look complete while still failing to use it.

Each `refresh` writes **two** files: the PEM bundle and `<bundle>.meta.json`
contains `generatedAt`, `nextUpdate` MDS, `serialNo`, sha256 bundle, number/dropped
per source, fingerprint list + `validTo`, and MDS chain fingerprint. Metadata
this is what boot warnings and alerts read.

Pin behavior to know:

- The real MDS chain stops at **GlobalSign Root R46** which does not join `x5c`.
  Therefore, in addition to verifying leaf's signature + identity, `refresh` pins
  chain fingerprint to metadata (TOFU). Changed chain **failed** except
`--accept-new-mds-chain`; check the manual first.
- `--mds-root <pem>` pins GlobalSign anchor explicitly; that chain
  it doesn't end there being rejected. This closes the TOFU gap and is recommended for
  operators whose download paths are not completely trusted.
- `--mds-blob <file>` / `--android-file` / `--apple-file` is used for
  reproduce refreshes without network (e.g. offline auditing). Fixed JWS verification
  runs on the given blob.

Download repeats itself for `429`/`5xx` (respecting `Retry-After`, maximum
three tries) — MDS does reply 429 when called nearby, and refreshes
a failed cron will therefore leave a stale bundle until the following week.

`--dry-run` runs download + verify + filter then prints what
**will** be written without touching the file — used to try out new chain pins
before replacing the production bundle. Unknown options are **rejected**, no
ignored: typos like `check --file <bundle>` fail with exit 1,
doesn't silently check the default bundle then exit 0 in cron.

NYX deliberately **doesn't** vendor root certificates in this repo: that's data
rotating/expired operations, and putting them into meaningful code
trusting copies that have never been reviewed. The vendor is
**mechanism** (`webauthnAttestation.ts`, `attestationRootsHealth.ts`) and tools
help above.

## Perilaku runtime

- Files are read once and then cached based on `path + mtime`; change contents
  files can be used immediately without restarting (as long as the server is not restarted with
  old env).
- Missing/empty files **throw** policy error during registration
  (fail-visible). Don't let the misconfiguration be "no root".
- Pins are valid for **all** new accounts as long as the attestation gate is on;
  make sure the bundle includes all device models you want to support.
- During vendor root rotation, write bundle containing old root **and** new, verify
  old & new device registration, then remove old root.
- A boot warning will appear if attestation is on but there is no root
  pinned, or if `ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=on`
  (`utils/startupSignals.ts`).
- [2026-10-17] `utils/attestationRootsHealth.ts` read bundle + metadata each
  boots and warns when: metadata is missing, `nextUpdate` MDS is past or
  live ≤30 days, there is expired root (or ≤30 days left), or sha256 bundle
  is different from metadata (files are replaced manually). Gauges
  `nyx_attestation_roots_expired_certs` and
  `nyx_attestation_roots_next_update_timestamp_seconds` fills alert
  `NyxAttestationRootExpired` / `NyxAttestationRootBundleStale`; rejection
  `root_not_trusted` has its own alert (`NyxAttestationRootNotTrusted`) plus
  rejection ratio rule (`NyxAttestationRejectionRateHigh`). Look
  `ops/prometheus/alerts.yml` group `nyx-app`.
- Boot warnings are only counted **on start**; after `refresh`, restart
  `nyx-api` so that the gauge (and alerts) also update, even though there is a new bundle
  used without restarting.

## Devices without platform authenticator

Registration policy asks for `authenticatorAttachment: 'platform'`+
`userVerification: 'required'`, means **Touch ID / Windows Hello / biometrics
Android-iOS**. Linux desktops (both Firefox and Chrome) have no platform
authenticator: `isUserVerifyingPlatformAuthenticatorAvailable()` value `false`
and `navigator.credentials.create()` immediately throw `NotAllowedError` with the
message "The request is not allowed by the user agent or the platform in the
current context…” — without any dialogue appearing.

The client (`web/src/lib/registerAttestation.ts`) checks that capability **before**
ceremony, so the user gets the message `registration_attestation_no_platform`, right
`NotAllowedError` raw. For devices like this the options are:

- register from a biometric cellphone or laptop (same origin & RP ID,
  `app.nyx-app.my.id`), then log in from the desktop; or
- install an external security key **after** the registration option is changed to
  `authenticatorAttachment: 'either'` (not supported code at this time), or
- temporarily turn off the gate (`ABUSE_REQUIRE_ATTESTATION=off`) — Turnstile
  and `ABUSE_REGISTRATION_GUARD` is still running.

Don't assume `NotAllowedError` as "user denied permission" without checking
preflight results: on Linux desktop the cause is structural, and advises the user
"try again" will never work.

## Passkey mode (used by this deployment since 2026-10-18)

The phone doesn't automatically pass either: the default Android/iOS passkey is credentials
**synced** in Google/Apple Password Manager — `fmt: none`,
`credentialDeviceType: multiDevice`, `backedUp: true`, AAGUID Google Password
Manager `ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4`. The rejection is visible in the log:

```
[WS-H] Attestation akun baru ditolak: { reason: 'NOT_HARDWARE_ATTESTATION',
  tier: 'none', deviceType: 'multiDevice', backedUp: true }
```

Because of this, strict gates can **only** be filled with FIDO2 security keys or credentials
device-bound. If the operator chooses to accept the passkey (as in this deployment),
three envs must be changed at the same time:

```bash
ABUSE_ATTESTATION_ALLOW_NONE=on      # terima fmt: none
ABUSE_ATTESTATION_ALLOW_SYNCED=on    # terima multiDevice
ABUSE_ATTESTATION_FORMATS=packed,tpm,android-key,apple,fido-u2f,none
```

`ALLOW_NONE=on` without `none` in `FORMATS` remains rejected
(`ATTESTATION_FORMAT_NOT_ALLOWED`) — the policy check order is just that,
and it is locked unit test.

Consequences to be aware of: gate no longer proves hardware, only the presence of
a WebAuthn authenticator with user verification; Sybil resistance rests on
Turnstile + `ABUSE_REGISTRATION_GUARD`. Passed accounts via `tier: none` created
**`isVerified=false`** (`server/src/routes/auth.ts`), so that uploads and other
verified features remain closed to the user added a real authenticator. Boot
warning `ABUSE_ATTESTATION_ALLOW_NONE=on: ...` deliberately appears at every start
so that this situation is unforgettable.

## Devices with no authenticator at all

Linux desktop without Touch ID/Windows Hello **and** without security key is not possible
runs the WebAuthn ceremony — not because the policy says no, but because it doesn't
there is an authenticator that can be called. For devices like this there is a path
tersendiri:

```bash
ABUSE_ATTESTATION_ALLOW_UNATTESTED=on
```

The flow: the client tries the ceremony first; if the device says it doesn't have one
authenticator platform (`ATTESTATION_NO_PLATFORM_AUTHENTICATOR`) or browser
does not support WebAuthn, the client resends the registration with
`attestationUnavailable: true`. The server accepts it **only** if the env is above
`on` and attestation requests come from global policy — if that
request is a per-ASN sybil burst heuristic, this path is rejected
(`mayWaiveAttestation`), so that ASNs who are being flooded cannot just escape
by claiming not to have an authenticator.

Remaining collateral for this path yield account:

- `isVerified=false` → upload (`SANDBOX_UPLOAD_RESTRICTION`) and broad search
  (`SANDBOX_SEARCH_RESTRICTION`) remains closed; users can add
  authenticator later to increase status.
- Turnstile + `ABUSE_REGISTRATION_GUARD` remains valid; metric
  `nyx_attestation_registration_total{result="unattested"}` creates the population
  visible, and a boot warning reminds that this gate does not prove
  device.
- Dialog cancellation by user (`NotAllowedError`) **doesn't** fall into this path —
  clients only use it for device capability failures.

## Keep bundles fresh (cron)

MDS gives `nextUpdate` (e.g. 2026-11-01) — past that date a list of roots that
can be verified it may be incomplete. Example weekly schedule:

```bash
0 4 * * 1 cd /opt/nyx && node scripts/attestation-roots.mjs refresh \
  --out /etc/nyx/attestation-roots.pem >> /var/log/nyx-roots-refresh.log 2>&1
```

`check` is suitable for a separate cron that just wants alerts (`--strict`
make warning exit 2 so cron sends email):

```bash
0 6 * * * cd /opt/nyx && node scripts/attestation-roots.mjs check \
  --bundle /etc/nyx/attestation-roots.pem --strict
```

## Dev / E2E environment

Chromium's virtual authenticator sends a single self-signed certificate
(`CN=Chromium Batch Certificate`), not a vendor chain. Two ways to test paths
ketat:

```bash
# (a) the exact pin of the certificate via fingerprint
ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=off \
ABUSE_ATTESTATION_ROOTS="AA:BB:..." ...

# (b) or include the certificate in the bundle
node scripts/attestation-roots.mjs bundle --out /tmp/chromium-root.pem cert.pem
ABUSE_ATTESTATION_ROOTS_FILE=/tmp/chromium-root.pem ...
```

Never use `ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=on` as
replace the pin in production: it accepts self-signed certificates made by anyone
as the "hardware" tier.
