import { createWithEqualityFn } from 'zustand/traditional';
import { decryptProfile } from '@lib/crypto-worker-proxy';
import { getProfileKey } from '@lib/keychainDb';
import { getAppRow, putAppRow } from '@lib/storage/appStorage';
import type { ProfileCacheRecord } from '@lib/storage/types';
// [docs/30 WS-F §30.10] kolom waktu cache profil di-seal (tidak ada pembaca).
import { sealLocalNumber } from '@lib/localAtRest';
import type { UserId } from '@nyx/shared';

export type DecryptedProfile = {
  name: string;
  username?: string; // Added field
  description?: string | null;
  /** URL yang siap dipakai UI: object URL hasil dekripsi, atau URL lama non-encrypted. */
  avatarUrl?: string | null;
  /** URL ciphertext di R2 (dipakai saat menyimpan ulang profil). */
  avatarCipherUrl?: string | null;
  /** Kunci file avatar; hanya ada di profil terenkripsi. */
  avatarKey?: string | null;
  avatarType?: string | null;
  autoDestructDays?: number | null; // Added field
};

/**
 * [PRIVACY 2026-12-01] Avatar E2E: `avatarUrl` + `avatarKey` di JSON profil
 * adalah URL ciphertext + kunci. UI tidak boleh memakai URL ciphertext sebagai
 * <img>, jadi di sini diubah menjadi object URL. Profil lama tanpa `avatarKey`
 * tetap memakai URL publiknya apa adanya.
 */
async function resolveProfileAvatar(profile: DecryptedProfile): Promise<DecryptedProfile> {
  const cipherUrl = profile.avatarCipherUrl
    ?? (profile.avatarUrl && !profile.avatarUrl.startsWith('blob:') ? profile.avatarUrl : null);

  if (!cipherUrl) return { ...profile, avatarCipherUrl: null };
  if (!profile.avatarKey) return { ...profile, avatarCipherUrl: cipherUrl };

  // Dynamic import: profil lama tanpa avatarKey tidak perlu memuat rantai crypto.
  const { resolveAvatarObjectUrl } = await import('@lib/encryptedAvatar');
  const pending = resolveAvatarObjectUrl(cipherUrl, profile.avatarKey, profile.avatarType);
  if (!pending) return { ...profile, avatarCipherUrl: cipherUrl, avatarUrl: null };

  try {
    const displayUrl = await pending;
    return { ...profile, avatarCipherUrl: cipherUrl, avatarUrl: displayUrl };
  } catch (error) {
    console.warn('[Profile] Failed to decrypt avatar', error);
    return { ...profile, avatarCipherUrl: cipherUrl, avatarUrl: null };
  }
}

type ProfileState = {
  profiles: Record<string, DecryptedProfile>;
  decryptAndCache: (userId: string | UserId, encryptedProfile: string | null) => Promise<DecryptedProfile>;
  getCacheOnly: (userId: string | UserId, encryptedProfile: string | null) => Promise<DecryptedProfile | null>;
};

/**
 * [FIX UI ANONYMOUS 2026-10-05] Selain key komposit `${id}_${epHash}` (kontrak
 * lama semua pemanggil), dekripsi yang SUKSES juga ditulis ke ALIAS plain-id.
 * Alasan: banyak UI (useUserProfile untuk participant tanpa encryptedProfile,
 * ContactRow untuk kontak tanpa ep) hanya bisa membaca key polos — dulu
 * mereka tak pernah melihat hasil dekripsi → nama/avatar jatuh ke
 * "Anonymous"/"Encrypted User" TANPA error console sama sekali.
 * Alias adalah derived cache: tidak menambah permukaan privasi (isi RAM sama,
 * hidup-hidupnya mengikuti proses/tab yang sama).
 */
export const useProfileStore = createWithEqualityFn<ProfileState>((set, get) => ({
  profiles: {},

  getCacheOnly: async (userId, encryptedProfile): Promise<DecryptedProfile | null> => {
    if (!encryptedProfile) return null;
    const cacheKey = `${userId}_${encryptedProfile.substring(0, 32)}`;

    // 1. Check RAM — HANYA key komposit milik `encryptedProfile` ini.
    //
    // [BUGFIX 2026-10-18] Dulu ada fallback ke alias plain-id. Itu membuat
    // `useUserProfile` menyematkan profil LAMA selamanya: begitu peer mengganti
    // avatar/nama, participant membawa ep baru → key komposit baru belum ada →
    // alias (hasil dekripsi ep lama) dikembalikan sebagai "cache cepat", fungsi
    // langsung return, dan dekripsi ep baru TIDAK PERNAH dijalankan. Gejalanya:
    // avatar di daftar chat & story tray tetap lama padahal bubble pesan dan
    // modal info (jalur `decryptAndCache` eksplisit) sudah berubah.
    // Alias tetap dipakai pemanggil yang memang tidak punya ep (lihat selector
    // `useUserProfile` dan `hydrateProfileForPlainId`).
    const cached = get().profiles[cacheKey];
    if (cached) return cached;

    // 2. Cek cache persisten (KvStore SQLite lewat appStorage)
    const cachedProfile = await getAppRow<ProfileCacheRecord>('profileCache', userId);
    if (cachedProfile && cachedProfile.encryptedHash === encryptedProfile) {
      const parsed = await resolveProfileAvatar({
        name: cachedProfile.name,
        avatarUrl: cachedProfile.avatarUrl,
        avatarKey: cachedProfile.avatarKey,
        avatarType: cachedProfile.avatarType,
        description: cachedProfile.description
      });
      // Populate RAM (komposit + alias plain-id)
      set((state) => ({ profiles: { ...state.profiles, [cacheKey]: parsed, [String(userId)]: parsed } }));
      return parsed;
    }
    return null;
  },

  decryptAndCache: async (userId, encryptedProfile) => {
    // 1. Generate composite cache key
    const cacheKey = encryptedProfile ? `${userId}_${encryptedProfile.substring(0, 32)}` : userId;
    const idKey = String(userId);

    // 2. Return RAM cache if exists. PEMANGGIL DENGAN ep: HANYA komposit yang
    // boleh short-circuit — alias bisa basa (ep peer sudah berganti), dan
    // pemanggil ber-ep justru membawa versi TERBARU yang wajib di-decrypt.
    // Alias hanya untuk pemanggil TANPA ep (cacheKey === idKey).
    const cached = get().profiles[cacheKey] ?? (encryptedProfile ? undefined : get().profiles[idKey]);
    if (cached) return cached;

    // 3. Default fallback
    const fallback: DecryptedProfile = { name: "Encrypted User" };
    if (!encryptedProfile) return fallback;

    // 4. Coba cache persisten (KvStore SQLite lewat appStorage)
    const cachedProfile = await getAppRow<ProfileCacheRecord>('profileCache', userId);
    if (cachedProfile && cachedProfile.encryptedHash === encryptedProfile) {
      const parsed = await resolveProfileAvatar({
        name: cachedProfile.name,
        avatarUrl: cachedProfile.avatarUrl,
        avatarKey: cachedProfile.avatarKey,
        avatarType: cachedProfile.avatarType,
        description: cachedProfile.description
      });
      set((state) => ({ profiles: { ...state.profiles, [cacheKey]: parsed, [idKey]: parsed } }));
      return parsed;
    }

    try {
      // 5. Cari ProfileKey di keychain
      const profileKey = await getProfileKey(userId);
      if (!profileKey) return fallback;

      // 6. Decrypt via Worker
      const jsonString = await decryptProfile(encryptedProfile, profileKey);
      const raw = JSON.parse(jsonString) as DecryptedProfile;
      const parsed = await resolveProfileAvatar(raw);

      // 7. Save to RAM — key komposit + alias plain-id (UI keyed polos ikut kebagian)
      set((state) => ({ profiles: { ...state.profiles, [cacheKey]: parsed, [idKey]: parsed } }));

      // 8. Simpan ke cache persisten SQLite. Simpan URL CIPHERTEXT + kunci,
      // bukan object URL (object URL mati setelah reload dan tidak boleh
      // dipakai lintas sesi).
      await putAppRow('profileCache', userId, {
        id: userId as UserId,
        name: parsed.name,
        avatarUrl: parsed.avatarCipherUrl || parsed.avatarUrl || null,
        avatarKey: parsed.avatarKey || null,
        avatarType: parsed.avatarType || null,
        description: parsed.description || null,
        encryptedHash: encryptedProfile,
        // [docs/30 WS-F §30.10] kolom waktu di-seal (tidak ada pembaca/indeks).
        updatedAt: (await sealLocalNumber(Date.now())) ?? Date.now()
      });

      return parsed;
    } catch (e) {
      console.error(`Failed to decrypt profile for ${userId}`, e);
      return fallback;
    }
  }
}), Object.is);

/**
 * [FIX UI ANONYMOUS 2026-10-05] Hydrator untuk UI yang TIDAK punya
 * encryptedProfile (participant panel grup, kontak tanpa ep):
 *   1. RAM alias plain-id sudah dijamin oleh decryptAndCache/getCacheOnly;
 *   2. Kalau kosong → cek profileCache di KvStore SQLite (seluruh file SQLite
 *      terenkripsi SQLite3MC; cache profil tidak menambah salinan plaintext);
 *   3. Kalau ada ep dari pemanggil → coba dekripsi penuh (satu kali).
 * Memanggil set() hanya bila memang menemukan profil (tidak spam re-render).
 */
export async function hydrateProfileForPlainId(userId: string | UserId, encryptedProfile?: string | null): Promise<DecryptedProfile | null> {
  const store = useProfileStore.getState();
  const idKey = String(userId);
  const direct = store.profiles[idKey];
  if (direct) return direct;

  const cachedProfile = await getAppRow<ProfileCacheRecord>('profileCache', userId).catch(() => undefined);
  if (cachedProfile) {
    const parsed = await resolveProfileAvatar({
      name: cachedProfile.name,
      avatarUrl: cachedProfile.avatarUrl,
      avatarKey: cachedProfile.avatarKey,
      avatarType: cachedProfile.avatarType,
      description: cachedProfile.description
    });
    useProfileStore.setState((state) => ({
      profiles: state.profiles[idKey] ? state.profiles : { ...state.profiles, [idKey]: parsed },
    }));
    return parsed;
  }

  if (encryptedProfile) {
    return store.decryptAndCache(userId, encryptedProfile);
  }
  return null;
}
