import { isPlainObject } from '@utils/typeGuards';
// web/src/lib/keyStorage.ts
import { getKvStore } from './storage/appKv';
import { keyVault } from './storage/idbKv';
import { sha256 } from 'hash-wasm';
import { getSodium } from './sodiumInitializer';

/**
 * Constant-time compare for password-derived hashes.
 *
 * `===` on strings stops at the first differing byte, so the time it takes
 * leaks how long a shared prefix is — enough to rebuild a hash byte by byte
 * from repeated attempts. The panic password is the last line of defence, so
 * its check must not leak. A length mismatch returns early: both sides are
 * fixed-size hex digests, so the length is not a secret.
 */
function hashesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const STORAGE_KEYS = {
  ENCRYPTED_KEYS: 'nyx_encrypted_keys',
  DEVICE_AUTO_UNLOCK_KEY: 'nyx_device_auto_unlock_key',
  DEVICE_AUTO_UNLOCK_READY: 'nyx_device_auto_unlock_ready',
  PANIC_HASH: 'nyx_panic_hash',
  KT_IDENTIFIER: 'nyx_kt_identifier',
};

// Helper for KV operations
const get = async <T>(key: string): Promise<T | undefined> => (await getKvStore()).get<T>(key);

const set = async (key: string, value: unknown) => {
  await (await getKvStore()).put({ key, value });
};

const del = async (key: string) => {
  await (await getKvStore()).delete(key);
};

const arrayBufferToBase64 = (buffer: Uint8Array) => {
  let binary = '';
  const len = buffer.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(buffer[i] ?? 0);
  }
  return window.btoa(binary);
};

// Panic hash HARUS terbaca sebelum vault terbuka (login setelah logout/reload),
// jadi tempatnya di vault IDB mentah `nyx-key-vault` — bukan `kvStore` SQLite
// yang kuncinya ter-seal masterSeed. `checkPanicPassword` dulu membaca SQLite
// dan selalu gagal setelah logout (fallback-nya `false`), sehingga panic
// password tidak pernah memicu wipe. Nilai di sini hanya hash Argon2id bergaram,
// bukan password. Argon2id berjalan di crypto worker (bukan main thread).
const getPanicRecord = async (): Promise<string | undefined> => {
  try {
    return await keyVault.get<string>(STORAGE_KEYS.PANIC_HASH);
  } catch (e) {
    console.warn('[KeyStorage] Hash panic password tidak terbaca dari vault IDB:', e);
    return undefined;
  }
};

const setPanicRecord = (value: string) =>
  keyVault.put({ key: STORAGE_KEYS.PANIC_HASH, value });

const delPanicRecord = () => keyVault.delete(STORAGE_KEYS.PANIC_HASH);

/** Hapus salinan legacy di SQLite bila vault sedang terbuka (best-effort). */
const delLegacyPanicRecord = async () => {
  try {
    await del(STORAGE_KEYS.PANIC_HASH);
  } catch {
    // Vault terkunci: salinan lama tidak berbahaya, akan dihapus saat set ulang.
  }
};

/**
 * Pindahkan hash panic versi lama (SQLite `kvStore`) ke vault IDB saat vault
 * terbuka. Idempoten; dijalankan fire-and-forget setelah unlock supaya pengguna
 * lama tidak kehilangan panic password hanya karena sempat logout sebelum
 * memperbarui build.
 */
const migrateLegacyPanicRecord = async () => {
  if (await getPanicRecord()) return;
  let legacy: string | undefined;
  try {
    legacy = await get<string>(STORAGE_KEYS.PANIC_HASH);
  } catch {
    return;
  }
  if (!legacy) return;
  await setPanicRecord(legacy);
  await delLegacyPanicRecord();
};

export const setPanicPassword = async (password: string) => {
  if (!password) {
    await delPanicRecord();
    await delLegacyPanicRecord();
    return;
  }
  
  const sodium = await getSodium();
  const saltBytes = sodium.randombytes_buf(16);
  const salt = arrayBufferToBase64(saltBytes);
  const params = {
    iterations: 2,
    memorySize: 19456,
    parallelism: 1,
    hashLength: 32
  };

  const { workerPanicHash } = await import('./crypto-worker-proxy');
  const hash = await workerPanicHash(password, salt, params.iterations, params.memorySize, params.parallelism);

  const record = {
    alg: "NYX_PANIC_VERIFY_V1",
    salt,
    params,
    hash
  };
  
  await setPanicRecord(JSON.stringify(record));
  await delLegacyPanicRecord();
};

/**
 * Verifikasi panic password.
 *
 * `get()` (KvStore SQLite) dibaca sebelum vault terbuka, dan kuncinya sendiri
 * ter-seal `ENC1:` dengan masterSeed — jadi pada perangkat baru / setelah state
 * lokal dikosongkan pembacaan itu bisa melempar `AtRestSealUnavailableError`.
 * Itu **bukan** alasan menggagalkan login: tanpa hash yang terbaca, jawabannya
 * adalah "bukan panic password". Error dari `workerPanicHash` tetap ditelan
 * seperti sebelumnya (fail-closed).
 */
export const checkPanicPassword = async (password: string): Promise<boolean> => {
  let storedRecordStr = await getPanicRecord();
  if (!storedRecordStr) {
    // Migrasi baris lama hanya mungkin saat vault terbuka; login setelah logout
    // tidak akan menemukannya dan tetap menjawab "bukan panic password".
    await migrateLegacyPanicRecord();
    storedRecordStr = await getPanicRecord();
  }
  if (!storedRecordStr) return false;
  
  try {
    if (!storedRecordStr.startsWith('{')) {
      const hash = await sha256(password);
      return hashesEqual(hash, storedRecordStr);
    }
    
    const _parsedRec = JSON.parse(storedRecordStr); if (!isPlainObject(_parsedRec)) return false; const record = _parsedRec as { alg: string; salt: string; params: { iterations: number; memorySize: number; parallelism: number; hashLength: number }; hash: string };
    if (record.alg !== "NYX_PANIC_VERIFY_V1") return false;
    
    const { workerPanicHash } = await import('./crypto-worker-proxy');
    const derivedHash = await workerPanicHash(password, record.salt, record.params.iterations, record.params.memorySize, record.params.parallelism);
    
    return hashesEqual(derivedHash, record.hash);
  } catch (e) {
    console.error("Error verifying panic password", e);
    return false;
  }
};

/**
 * Menyimpan Encrypted Private Keys ke vault IDB mentah.
 *
 * Blob ini sudah terenkripsi dengan password, dan harus dibaca **sebelum**
 * vault terbuka untuk mendapatkan masterSeed. Menaruhnya di SQLite membuat
 * siklus: kunci SQLite butuh masterSeed, masterSeed butuh blob ini.
 */
export const saveEncryptedKeys = async (keysData: string) => {
  try {
    await keyVault.put({ key: STORAGE_KEYS.ENCRYPTED_KEYS, value: keysData });
  } catch (error) {
    console.error('Failed to save keys to IndexedDB:', error);
    throw new Error('Storage failure');
  }
};

/** Mengambil Encrypted Private Keys dari vault IDB mentah. */
export const getEncryptedKeys = async (): Promise<string | undefined> => {
  try {
    const value = await keyVault.get<string>(STORAGE_KEYS.ENCRYPTED_KEYS);
    return typeof value === 'string' ? value : undefined;
  } catch (error) {
    console.error('Failed to retrieve keys from IndexedDB:', error);
    return undefined;
  }
};

const OBFUSCATION_MASK = "NX_AUTH_MASK_2026";

const obfuscate = (text: string): string => {
  const chars = text.split('').map((c, i) => 
    String.fromCharCode(c.charCodeAt(0) ^ OBFUSCATION_MASK.charCodeAt(i % OBFUSCATION_MASK.length))
  );
  return btoa(chars.join(''));
};

const deobfuscate = (b64: string): string => {
  try {
    const chars = atob(b64).split('').map((c, i) => 
      String.fromCharCode(c.charCodeAt(0) ^ OBFUSCATION_MASK.charCodeAt(i % OBFUSCATION_MASK.length))
    );
    return chars.join('');
  } catch {
    return '';
  }
};

// Nilai obfuscated selalu b64 → ketika di-XOR balik menghasilkan ASCII printable.
// Nilai legacy plain (pra-obfuscation) umumnya gagal atob atau menghasilkan
// byte tak-printable — dipakai untuk membedakan keduanya TANPA heuristik
// panjang/char '=' yang salah mengklasifikasi key obfuscated pendek.
const isPrintableAscii = (s: string): boolean =>
  s.length > 0 && [...s].every(c => {
    const code = c.charCodeAt(0);
    return code >= 32 && code <= 126;
  });

// Coba deobfuscate dulu; jika hasilnya bukan printable ASCII, anggap stored
// adalah legacy plain dan kembalikan apa adanya. Format frozen — jangan ubah
// skema XOR/mask (lihat OBFUSCATION_MASK).
const resolveStoredAutoUnlockKey = (stored: string): string | undefined => {
  const deobf = deobfuscate(stored);
  if (deobf && isPrintableAscii(deobf)) return deobf;
  return isPrintableAscii(stored) ? stored : undefined;
};

// ===========================================================================
// AUTO-UNLOCK KEY — keyed per user [FIX #5]
// ===========================================================================
// Sebelumnya hanya satu slot sessionStorage global (nyx_device_auto_unlock_key).
// Saat dua akun dipakai bergantian di tab yang sama, auto-unlock key milik
// akun A bisa terpaksa untuk bundle akun B (gagal dekrip) — dan lebih buruk,
// akun B bisa MENIMPA slot milik akun A saat login. Kini setiap user punya
// slot sendiri, di-scope per userId.
//
// Identitas user diambil otomatis: auth store dulu (sumber hidup), fallback ke
// localStorage 'user' (untuk alur restart sebelum store terisi, mis. tryAutoUnlock
// di bootstrap — bootstrap selalu set user SEBELUM memanggil tryAutoUnlock).

const getActiveUserId = (): string | null => {
  try {
    // 1. Auth store (dibaca lewat `globalThis` untuk menghindari cycle module).
    const mod = (globalThis as Record<string, unknown>).__nyxAuthStore as
      | { getState: () => { user?: { id?: string } | null } }
      | undefined;
    const uid = mod?.getState?.().user?.id;
    if (uid) return uid;
  } catch { /* fallthrough */ }
  try {
    // 2. Fallback localStorage 'user' (dipersist di login/bootstrap).
    const raw = localStorage.getItem('user');
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed) && typeof parsed.id === 'string' && parsed.id) return parsed.id;
    }
  } catch { /* fallthrough */ }
  return null;
};

/** Set identitas user aktif untuk scoping auto-unlock key (register flow: user belum ada di store/localStorage saat save). Berlaku SEKALI — setelah itu identitas kembali dibaca dari auth store/localStorage. */
let pendingIdentity: string | null = null;
export const setAutoUnlockIdentity = (userId: string) => {
  pendingIdentity = userId;
};

/**
 * [TEST-ISOLATION] `pendingIdentity` adalah state module-level one-shot; tanpa
 * reset, kebocoran antar-test bisa membuat test pass secara semu (identity dari
 * test sebelumnya dipakai oleh test berikutnya). Hanya untuk test.
 */
export const __resetAutoUnlockIdentityForTest = () => {
  pendingIdentity = null;
};
const consumeScopedKey = (base: string): string => {
  if (pendingIdentity) {
    const uid = pendingIdentity;
    pendingIdentity = null; // one-shot
    return `${base}:${uid}`;
  }
  const uid = getActiveUserId() ?? 'anon';
  return `${base}:${uid}`;
};

/**
 * [docs/30 §30.5 WS-A] Identifier mentah akun aktif (Argon2id 32 byte, base64url)
 * — **bukan** nilai ter-pepper yang di-echo server.
 *
 * Dipakai hanya untuk melampirkan bukti kepemilikan saat upload bundle
 * (`POST /keys/prekey-bundle`): tanpa nilai ini server tidak bisa menurunkan
 * search key log (DB hanya menyimpan identifier ter-pepper), sehingga rotasi
 * kunci identitas tidak tercatat dan peer melihat `mismatch` (kunci tersaji ≠
 * kunci log) — `docs/32` §32.7 poin 2.
 *
 * Disimpan ter-seal `ENC1:` (masterSeed) di `kvStore`, **scoped per user**: akun
 * lain di tab/browser yang sama tidak boleh mewarisi identifier ini (search key
 * salah = entri log ditolak server, atau lebih buruk: tertulis untuk akun lain).
 * Saat vault terkunci, `decryptValueAtRest` mengembalikan null → pemanggil hanya
 * kehilangan lampiran identifier (server mencatat `no_identifier`), bukan gagal.
 */
const ktIdentifierSlot = (scope: string) => `${STORAGE_KEYS.KT_IDENTIFIER}:${scope}`;

/** Slot identifier dibaca TANPA mengkonsumsi `pendingIdentity` (lihat save). */
const ktIdentifierScope = (): string => getActiveUserId() ?? 'anon';

// Impor dinamis (bukan statis): `keychainDb` menyentuh store auth + crypto worker,
// sedangkan `keyStorage` dipakai jalur registrasi/login yang sensitif urutan.
const sealAtRest = async (value: string): Promise<string> =>
  (await import('./keychainDb')).encryptValueAtRest(value);
const openAtRest = async (value: string): Promise<string | null> =>
  (await import('./keychainDb')).decryptValueAtRest(value);

/**
 * Simpan identifier akun.
 *
 * `userId` opsional dan **disarankan** di jalur register: di titik itu user belum
 * ada di store/localStorage, dan `pendingIdentity` milik auto-unlock key tidak
 * boleh dikonsumsi lebih dulu (kalau dikonsumsi, auto-unlock key justru tertulis
 * ke slot `anon` — regresi [FIX #5]).
 */
export const saveKtIdentifier = async (usernameHash: string, userId?: string): Promise<void> => {
  if (!usernameHash) return;
  // [audit D7] Identifier akun adalah pengenal stabil: kalau belum bisa disegel
  // (vault terkunci), lewati penulisan. Dulu nilainya disimpan plaintext, jadi
  // localStorage memuat hash username tanpa perlindungan sama sekali.
  try {
    await set(ktIdentifierSlot(userId ?? ktIdentifierScope()), await sealAtRest(usernameHash));
  } catch (e) {
    console.warn('[KeyStorage] Identifier KT tidak disimpan (at-rest seal tidak tersedia):', e);
  }
};

/** Baca identifier akun aktif; `undefined` bila belum ada atau vault terkunci. */
export const getKtIdentifier = async (): Promise<string | undefined> => {
  const stored = await get<unknown>(ktIdentifierSlot(ktIdentifierScope()));
  if (typeof stored !== 'string' || stored.length === 0) return undefined;
  const plain = await openAtRest(stored);
  return plain && plain.length > 0 ? plain : undefined;
};

/** Hapus identifier akun aktif (logout). Slot akun lain tidak tersentuh. */
export const clearKtIdentifier = async (): Promise<void> => {
  await del(ktIdentifierSlot(ktIdentifierScope()));
};

export const saveDeviceAutoUnlockKey = async (key: string) => {
  try {
    const obfKey = obfuscate(key);
    // Auto-unlock key HANYA hidup di sessionStorage (berakhir saat tab ditutup).
    // Tidak lagi dipersist ke IndexedDB — service worker tidak melakukan dekripsi
    // notifikasi (konten didekripsi app-side), jadi persistence permanen tidak diperlukan
    // dan hanya menambah surface bagi penyerang dengan akses disk lokal.
    sessionStorage.setItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY), obfKey);
    // Nilai lama di SQLite tidak dibaca lagi oleh getDeviceAutoUnlockKey; wipe
    // mengosongkan seluruh database. Jangan sentuh SQLite di sini — jalur ini
    // juga berjalan sebelum kunci DB tersedia.

    // Sesi sudah ter-unlock → jalankan migrasi enkripsi at-rest keychain,
    // lalu migrasi vault (docs/30 WS-F §30.10 poin 2: baris lama yang masih
    // plaintext di-seal + bucket indeks diisi). Fire-and-forget; keduanya
    // idempoten, dan yang kedua menunggu yang pertama selesai supaya tidak
    // berebut masterSeed/queue.
    import('./keychainDb')
      .then(m => m.migrateKeychainAtRestEncryption())
      .then(() => import('./shadowVaultDb'))
      .then(m => m.shadowVault.migrateAtRestSealing())
      .then(() => migrateLegacyPanicRecord())
      .catch(e => console.warn('[KeyStorage] At-rest migration failed:', e));
  } catch {
    console.error('Failed to save device auto unlock key');
    throw new Error('Storage failure');
  }
};

export const getDeviceAutoUnlockKey = async (): Promise<string | undefined> => {
  try {
    // GET tidak boleh mengonsumsi pendingIdentity (itu untuk operasi SET di
    // register). Baca scoped pakai identitas aktif saja.
    const scopedReadKey = `${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY}:${getActiveUserId() ?? 'anon'}`;
    const stored = sessionStorage.getItem(scopedReadKey);
    if (!stored) {
      // Migrasi: key legacy global (tanpa scope) tetap dikenali agar sesi yang
      // sudah jalan tidak terputus setelah update. Dibaca sekali, tidak ditulis balik.
      const legacy = sessionStorage.getItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY);
      if (!legacy) return undefined;
      return resolveStoredAutoUnlockKey(legacy);
    }

    return resolveStoredAutoUnlockKey(stored);
  } catch {
    console.error('Failed to retrieve device auto unlock key');
    return undefined;
  }
};

/**
 * Menetapkan status siap auto-unlock perangkat (sessionStorage, keyed per user).
 */
export const setDeviceAutoUnlockReady = async (isReady: boolean) => {
  try {
    sessionStorage.setItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY), isReady ? 'true' : 'false');
  } catch (error) {
    console.error('Failed to set device auto unlock ready status to sessionStorage:', error);
  }
};

/**
 * Mengambil status siap auto-unlock perangkat (sessionStorage, keyed per user).
 */
export const getDeviceAutoUnlockReady = async (): Promise<boolean> => {
  try {
    const isReady = sessionStorage.getItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY));
    // Legacy global fallback (migrasi).
    if (isReady === null) {
      return sessionStorage.getItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY) === 'true';
    }
    return isReady === 'true';
  } catch (error) {
    console.error('Failed to get device auto unlock ready status from sessionStorage:', error);
    return false;
  }
};

/**
 * Menghapus auto-unlock key milik USER AKTIF saja — logout akun A tidak
 * menghapus sesi unlock akun B di tab yang sama.
 */
export const clearKeys = async () => {
  try {
    sessionStorage.removeItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY));
    sessionStorage.removeItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY));
    // Encrypted keys ikut dihapus saat logout; instalasi ID tetap.
    await keyVault.delete(STORAGE_KEYS.ENCRYPTED_KEYS);
    sessionStorage.removeItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY);
    sessionStorage.removeItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY);
  } catch (error) {
    console.error('Failed to clear session keys:', error);
  }
};

/**
 * Cek apakah user punya keys tersimpan (buat logic redirect login)
 */
export const hasStoredKeys = async (): Promise<boolean> => {
  const keys = await getEncryptedKeys();
  return !!keys;
};
