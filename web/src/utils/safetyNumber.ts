import { getSodium } from '@lib/sodiumInitializer';

/**
 * [PQ-only 2026-12-04] Safety number = identitas perangkat X-Wing (1.216 B) +
 * kunci verifikasi ML-DSA-65 (1.952 B). Tidak ada komponen X25519/Ed25519:
 * identitas klasik sudah tidak ada di bundle, jadi tidak ada bentuk transcript
 * kedua yang perlu dinormalisasi.
 */
export interface PeerSecurityInfo {
  pqPublicKey?: string;
  signingKeyV2?: string | null;
}

async function concat(parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export async function computeSafetyNumberParts(
  myPqIdentityKey: Uint8Array,
  mySigningV2Key: Uint8Array,
  peer: PeerSecurityInfo
) {
  const sodium = await getSodium();

  if (!peer.pqPublicKey || !peer.signingKeyV2) {
    throw new Error('Peer belum mengunggah kunci PQ lengkap');
  }

  const theirPqIdentityKey = sodium.from_base64(peer.pqPublicKey, sodium.base64_variants.URLSAFE_NO_PADDING);
  const theirSigningV2Key = sodium.from_base64(peer.signingKeyV2, sodium.base64_variants.URLSAFE_NO_PADDING);

  if (myPqIdentityKey.length !== sodium.crypto_kem_xwing_PUBLICKEYBYTES) {
    throw new Error(`Invalid myPqIdentityKey length: ${myPqIdentityKey.length}`);
  }
  if (mySigningV2Key.length !== sodium.crypto_sign_ml_dsa_65_PUBLICKEYBYTES) {
    throw new Error(`Invalid mySigningV2Key length: ${mySigningV2Key.length}`);
  }
  if (theirPqIdentityKey.length !== sodium.crypto_kem_xwing_PUBLICKEYBYTES) {
    throw new Error(`Invalid peer pqPublicKey length: ${theirPqIdentityKey.length}`);
  }
  if (theirSigningV2Key.length !== sodium.crypto_sign_ml_dsa_65_PUBLICKEYBYTES) {
    throw new Error(`Invalid peer signingKeyV2 length: ${theirSigningV2Key.length}`);
  }

  return {
    myPublicKeyCombined: await concat([myPqIdentityKey, mySigningV2Key]),
    theirPublicKeyCombined: await concat([theirPqIdentityKey, theirSigningV2Key]),
  };
}
