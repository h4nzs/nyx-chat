# WebAuthn attestation fixture (TEST KEY)

Generates `server/scripts/webauthn-attestation-fixtures.ts`. Don't use it
in production: the private key is here for testing only.

| File | Contents |
|---|---|
| `root-ca.der` | test root CA (`basicConstraints=CA:TRUE`) — TPM/FIDO root replacement |
| `intermediate-ca.der` | intermediate CA test — real chain often stops here (root does not join x5c) |
| `leaf-aik.der` | leaf `OU=Authenticator Attestation` with EKU AIK TPM `2.23.133.8.3` |
| `leaf-chained.der` | intermediate signed leaf (3 level pathway test) |
| `leaf-plain.der` | leaf `OU=Authenticator Attestation` without EKU (test negative fmt `tpm`) |
| `leaf-*.key.pem` | ECDSA P-256 leaf pair key (for signing attestation in test) |

Test root SHA-256 fingerprint: `43:8F:DD:FD:19:5A:6A:77:6D:02:40:E9:B5:73:FD:5B:79:68:90:10:D0:7A:60:D5:46:30:67:1B:D9:06:91:22`

Regeneration: `pnpm --filter nyx-server exec tsx scripts/webauthn-attestation-fixtures.ts`
