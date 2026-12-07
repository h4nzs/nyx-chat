// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { createWithEqualityFn } from "zustand/traditional";
import { buildBundleV2Message, MinimalUserSchema, mlDsaGetPublicKey, PQ_V2_DOMAINS } from '@nyx/shared';
import { authFetch, api, ApiError } from "@lib/api";
// [docs/30 §30.12 WS-H] Attestation perangkat untuk akun baru.
import {
  attestationErrorKey,
  createRegistrationAttestation,
  isAttestationRequiredError,
  isDeviceUnattestableError,
  type RegistrationAttestation
} from "@lib/registerAttestation";
import { disconnectSocket, connectSocket } from '@lib/transportClient';
import { clearAuthCookies } from "@lib/tokenStorage";
import { useModalStore } from "./modal";
import { useConversationStore } from "./conversation";
import { useMessageStore } from "./message";
import toast from "react-hot-toast";
import { getEncryptedKeys, saveEncryptedKeys, clearKeys, hasStoredKeys, getDeviceAutoUnlockKey, saveDeviceAutoUnlockKey, setDeviceAutoUnlockReady, setAutoUnlockIdentity, saveKtIdentifier, getKtIdentifier, clearKtIdentifier } from "@lib/keyStorage";
import type { RetrievedKeys } from "@lib/crypto-worker-proxy";
import { workerMlDsaSign } from "@lib/crypto-worker-proxy";
import { getBrowserFingerprint } from "@utils/fingerprint";
import { checkAndRefillOneTimePreKeys, resetOneTimePreKeys } from "@utils/crypto";
import type { UserId, User, SubscriptionTier } from '@nyx/shared';
import { executeLocalWipe } from "@lib/nukeProtocol";
import i18n from '../i18n';
// [2026-10-27] Error 4xx dari server berbentuk kode mesin (`RATE_LIMITED`,
// `SANDBOX_UPLOAD_RESTRICTION`) — jangan pernah ditampilkan mentah ke toast.
import { apiErrorTranslator, formatApiOrLocalError } from '@lib/apiErrorText';

const apiErrorText = (error: unknown): string =>
  formatApiOrLocalError(
    error,
    apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)),
    i18n.t('errors:api_unknown')
  );
import { prefetchAppChunks } from '@lib/prefetch';
import { isPushSupported } from '@lib/pushSupport';

// ✅ Helper pendeteksi nama perangkat
// [LINK 2026-10-18] diekspor agar halaman tautkan-perangkat memakai label yang
// SAMA dengan yang dikirim saat login/registrasi (nama device konsisten di
// Session Manager).
export const getDeviceName = () => {
    const ua = navigator.userAgent;
    let browser = "Web Browser";
    let os = "Unknown OS";
    
    if (ua.includes("Firefox")) browser = "Firefox";
    else if (ua.includes("Edg")) browser = "Edge";
    else if (ua.includes("Chrome")) browser = "Chrome";
    else if (ua.includes("Safari") && !ua.includes("Chrome")) browser = "Safari";

    if (ua.includes("Win")) os = "Windows";
    else if (ua.includes("Mac")) os = "MacOS";
    else if (ua.includes("Linux")) os = "Linux";
    else if (ua.includes("Android")) os = "Android";
    else if (ua.includes("like Mac")) os = "iOS";

    return `${browser} on ${os}`;
};

/**
 * Retrieves the persisted signed pre-key, signs it with the identity signing key,
 * and uploads the bundle to the server.
 * Also checks and refills One-Time Pre-Keys (OTPK).
 */
let isSettingUpKeys = false;
let lastPrekeySetup = 0;

export async function setupAndUploadPreKeyBundle() {
  if (isSettingUpKeys) return;
  const now = Date.now();
  if (now - lastPrekeySetup < 60000) return; // 1 minute cooldown

  isSettingUpKeys = true;

  try {
    const { getSodiumLib } = await import('@utils/crypto');
    
    const { getPqEncryptionKeyPair, getPqSignedPreKeyPair, getSigningV2KeyPair } = useAuthStore.getState();

    const sodium = await getSodiumLib();
    const { publicKey: pqIdentityKey } = await getPqEncryptionKeyPair();
    const { publicKey: pqSignedPreKey } = await getPqSignedPreKeyPair();

    const pqIdentityKeyB64 = sodium.to_base64(pqIdentityKey, sodium.base64_variants.URLSAFE_NO_PADDING);

    // [docs/35 Fase 1.3] Bundle v2 — autentikasi ML-DSA-65 atas seluruh material
    // kunci; satu-satunya identitas perangkat.
    const signingV2Keys = await getSigningV2KeyPair();
    if (!signingV2Keys) throw new Error('Kunci verifikasi ML-DSA perangkat tidak tersedia.');
    const signingKeyV2B64 = sodium.to_base64(signingV2Keys.publicKey, sodium.base64_variants.URLSAFE_NO_PADDING);
    const message = buildBundleV2Message({
      pqIdentityKey,
      pqSignedPreKey,
      signingKeyV2: signingV2Keys.publicKey,
    });
    const signatureV2 = await workerMlDsaSign(message, signingV2Keys.secretKey, PQ_V2_DOMAINS.BUNDLE);

    // [Temuan #2] Kirim salinan encryptedPrivateKey terbaru bersama bundle —
    // tanpa ini, rotasi kunci membiarkan kolom device di server memegang bundle
    // identitas LAMA, dan login blind di device baru mengadopsi bundle basi itu.
    const encryptedPrivateKeys = await getEncryptedKeys();

    // [docs/30 §30.5 WS-A] Identifier mentah ikut dikirim HANYA agar server bisa
    // menulis entri log bila kunci identitas ini berbeda dari yang tercatat
    // (server tak bisa menurunkan search key dari identifier ter-pepper). Tanpa
    // nilai ini rotasi tetap jalan, hanya tidak tercatat (`no_identifier`).
    const ktIdentifier = await getKtIdentifier();

    const bundle = {
      pqIdentityKey: pqIdentityKeyB64,
      signingKeyV2: signingKeyV2B64,
      signatureV2: sodium.to_base64(signatureV2, sodium.base64_variants.URLSAFE_NO_PADDING),
      ...(ktIdentifier ? { usernameHash: ktIdentifier } : {}),
      ...(encryptedPrivateKeys ? { encryptedPrivateKeys } : {}),
      signedPreKey: {
        pqKey: sodium.to_base64(pqSignedPreKey, sodium.base64_variants.URLSAFE_NO_PADDING),
      },
    };
    await authFetch("/api/keys/prekey-bundle", {
      method: "POST",
      body: JSON.stringify(bundle),
    });

    lastPrekeySetup = Date.now();
    await checkAndRefillOneTimePreKeys();

  } catch (e) {
    console.error("Failed to set up and upload pre-key bundle:", e);
    throw e;
  } finally {
    isSettingUpKeys = false;
  }
}

export type { User };

type State = {
  user: User | null;
  accessToken: string | null;
  isLoading: boolean;
  isBootstrapping: boolean;
  isInitializingCrypto: boolean;
  sendReadReceipts: boolean;
  hasRestoredKeys: boolean;
  // True selama proses login/dekripsi kunci berlangsung (state `hasRestoredKeys`
  // belum settle). Dipakai agar modal "New Device Detected" tidak flash terbuka
  // beberapa detik di device yang sama (jendela antara baseline false → true).
  isUnlocking: boolean;
  blockedUserIds: string[];
  // Monotonic counter incremented on every successful login/registration.
  // Used by socketListeners to ignore stale force_logout events from a previous
  // session (see connectionLoginGeneration in socketListeners.ts).
  loginGeneration: number;
};

type RegisterResponse = {
  phrase: string;
  userId: string;
};

type Actions = {
  bootstrap: (force?: boolean) => Promise<void>;
  tryAutoUnlock: () => Promise<boolean>;
  lockApp: () => void;
  login: (usernameHash: string, password: string, restoredNotSynced?: boolean) => Promise<void>;
  registerAndGeneratePhrase: (data: { 
    encryptedProfile: string; 
    usernameHash: string; // Blind Index
    password: string; 
    turnstileToken?: string; 
  }) => Promise<RegisterResponse>;
  
  logout: () => Promise<void>;
  emergencyLogout: () => Promise<void>; // Nuclear Option
  getPqEncryptionKeyPair: () => Promise<{ publicKey: Uint8Array, privateKey: Uint8Array }>;
  getPqSignedPreKeyPair: () => Promise<{ publicKey: Uint8Array, privateKey: Uint8Array }>;
  getSigningV2KeyPair: () => Promise<{ publicKey: Uint8Array, secretKey: Uint8Array } | undefined>;
  getMasterSeed: () => Promise<Uint8Array | undefined>;
  /**
   * Master seed **tanpa** memunculkan prompt password: cache dulu, lalu coba
   * auto-unlock; `undefined` bila vault benar-benar terkunci. Dipakai jalur
   * "best effort" seperti sealing at-rest (keychain) yang tidak boleh memblokir
   * UI dengan modal (mis. saat registrasi, saat vault belum ter-unlock).
   */
  getMasterSeedIfUnlocked: () => Promise<Uint8Array | undefined>;
  setUser: (user: User) => void;
  setAccessToken: (token: string | null) => void;
  updateProfile: (data: { encryptedProfile: string }) => Promise<void>;
  updateSubscription: (tier: SubscriptionTier) => void;
  updateAvatar: (avatar: File) => Promise<{ url: string; key: string; type: string }>;
  setReadReceipts: (value: boolean) => void;
  setHasRestoredKeys: (hasKeys: boolean) => void;
  blockUser: (userId: string) => Promise<void>;
  unblockUser: (userId: string) => Promise<void>;
  loadBlockedUsers: () => Promise<void>;
  setDecryptedKeys: (keys: RetrievedKeys) => void;
  silentRefresh: () => Promise<boolean>;
};

async function getReadyServiceWorker(timeoutMs = 1500): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

/**
 * Jalankan satu langkah logout dengan batas waktu.
 *
 * [BUG 2026-11-11] WebKit menggantung `logout()` tanpa pernah menyelesaikan
 * promise-nya (smoke nightly run 42987574442: `page.evaluate(logout)` tidak
 * pernah kembali, tes mati di timeout 240 dtk). Kandidat yang paling mungkin:
 * `fetch` logout atau transaksi IndexedDB/Dexie saat membersihkan kunci.
 * Logout adalah soft-logout: kegagalan pembersihan lokal tidak boleh menahan
 * seluruh sesi, sedangkan cookie HttpOnly `rt` sudah dicabut server. Jadi setiap
 * langkah diberi batas dan dilanjutkan bila lewat.
 */
async function settleWithin<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[logout] ${label} melewati ${ms} ms; dilanjutkan`);
          resolve(undefined);
        }, ms);
      }),
    ]);
  } catch (e) {
    console.warn(`[logout] ${label} gagal:`, e);
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * [BUG 2026-11-11] Jejak langkah logout, HANYA di build DEV.
 *
 * Smoke WebKit mendarat di `logout()` yang tidak pernah selesai dan tidak ada
 * satu pun peringatan `settleWithin` yang muncul — jadi timer di halaman tidak
 * pernah berbunyi dan langkah yang membekukan main thread tidak terlihat dari
 * luar. Penanda ini membuat langkah terakhir yang tercetak menjadi bukti, bukan
 * dugaan (nightly run 43015446345). Murah, dan tidak ikut ke build produksi.
 */
function logoutMark(step: string): void {
  if (import.meta.env.DEV) console.debug(`[logout] ${step}`);
}

let privateKeysCache: RetrievedKeys | null = null;
type PqKeyPair = { publicKey: Uint8Array; privateKey: Uint8Array };
// `crypto_kem_xwing_seed_keypair()` mahal dan mengembalikan array baru tiap
// panggilan. Cache di-key oleh seed yang sudah dimiliki `privateKeysCache`
// supaya vault dan operasi grup tidak menurunkan ulang keypair yang sama.
let pqEncryptionKeyPairCache: { seed: Uint8Array; keyPair: PqKeyPair } | null = null;
let pqSignedPreKeyPairCache: { seed: Uint8Array; keyPair: PqKeyPair } | null = null;

function clearPrivateKeyMaterial(): void {
  privateKeysCache = null;
  pqEncryptionKeyPairCache = null;
  pqSignedPreKeyPairCache = null;
}

let refreshPromise: Promise<boolean> | null = null;
let keysRetrievalPromise: Promise<RetrievedKeys> | null = null;

// [BUGFIX 2026-10-18] Sifat kegagalan refresh TERAKHIR. Pemanggil (authFetch)
// perlu membedakan "server menolak sesi" (401/403 → logout wajar) dari
// "jaringan/timeout/5xx" (sesi belum tentu mati → JANGAN logout & JANGAN revoke
// family, karena itu mematikan tab/perangkat lain dan memicu false
// reuse-detection). Modul-level (bukan state zustand) supaya tidak memicu
// render percabangan.
let lastRefreshFailureKind: 'auth' | 'transient' | null = null;

/** `null` = tidak ada kegagalan sejak refresh terakhir yang dipanggil. */
export function getLastRefreshFailureKind(): 'auth' | 'transient' | null {
  return lastRefreshFailureKind;
}

export const useAuthStore = createWithEqualityFn<State & Actions>((set, get) => {
  const savedUser = localStorage.getItem("user");
  const savedReadReceipts = localStorage.getItem('sendReadReceipts');
  
  let initialUser: User | null = null;
  if (savedUser) {
    try {
        const parsedData = JSON.parse(savedUser);
        const validated = MinimalUserSchema.safeParse(parsedData);
        if (validated.success) {
            initialUser = validated.data;
        } else {
            console.warn("[Zustand Persist] Corrupted user data in localStorage, dropping...");
            localStorage.removeItem("user");
        }
    } catch {
        console.warn("[Zustand Persist] Invalid JSON in localStorage, dropping...");
        localStorage.removeItem("user");
    }
  }

  const retrieveAndCacheKeys = async (): Promise<RetrievedKeys> => {
    if (privateKeysCache) {
        return privateKeysCache;
    }
    if (keysRetrievalPromise) {
        return keysRetrievalPromise;
    }

    keysRetrievalPromise = (async () => {
      try {
        const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');

        let autoUnlockKey: string | undefined | null = null;
        let encryptedKeys: string | undefined | null = null;

        try {
          autoUnlockKey = await getDeviceAutoUnlockKey();
          encryptedKeys = await getEncryptedKeys();
        } catch (_e) {
          console.error("Failed to read keys/auto-unlock info:", _e);
        }

        // Attempt auto-unlock if both exist
        if (autoUnlockKey && encryptedKeys) {
          try {
            const result = await retrievePrivateKeys(encryptedKeys, autoUnlockKey);
            if (result.success) {
              privateKeysCache = result.keys;
              return result.keys;
            }
          } catch (e) {}
        }

        // Fallback: Prompt user for password manually
        const promptForPassword = async (retrieveFn: typeof retrievePrivateKeys): Promise<RetrievedKeys> => {
          return new Promise((resolve, reject) => {
            let isSubmissionStarted = false;
            let isResolvedOrRejected = false;

            const unsubscribe = useModalStore.subscribe((state) => {
              // If the modal is closed and we haven't started a submission or already resolved/rejected
              if (!state.isPasswordPromptOpen && !isSubmissionStarted && !isResolvedOrRejected) {
                isResolvedOrRejected = true;
                unsubscribe();
                // Short delay to ensure no race with a very fast cancel callback
                setTimeout(() => {
                   reject(new Error("Password prompt closed without input."));
                }, 100);
              }
            });

            const cleanup = () => {
              isResolvedOrRejected = true;
              unsubscribe();
            };

            useModalStore.getState().showPasswordPrompt(async (password) => {
              if (isResolvedOrRejected) return;

              // [BIOMETRIC RAM-UNLOCK] Modal mengirim null saat vault sudah
              // terbuka via biometric (unlockFromRecoveryPhrase → setDecryptedKeys
              // → privateKeysCache terisi, TANPA menyentuh bundle IDB). Ambil
              // kunci dari cache — JANGAN reject sebagai "password not provided".
              if (password === null || password === undefined) {
                if (privateKeysCache) {
                  cleanup();
                  resolve(privateKeysCache);
                  return;
                }
                cleanup();
                reject(new Error("Password not provided."));
                return;
              }

              if (!password) { 
                cleanup();
                reject(new Error("Password not provided.")); 
                return; 
              }

              isSubmissionStarted = true;

              try {
                const keysInner = await getEncryptedKeys();
                if (!keysInner) { 
                  cleanup();
                  reject(new Error("Encrypted private keys not found.")); 
                  return; 
                }

                const result = await retrieveFn(keysInner, password);
                if (!result.success) {
                  const reason = result.reason === 'incorrect_password' ? "Incorrect password." : `Failed to retrieve keys: ${result.reason}`;
                  cleanup();
                  reject(new Error(reason));
                  return;
                }

                cleanup();
                privateKeysCache = result.keys;
                resolve(result.keys);
              } catch (e) {
                cleanup();
                reject(e);
              }
            });
          });
        };

        return await promptForPassword(retrievePrivateKeys);
      } finally {
        keysRetrievalPromise = null;
      }
    })();

    return keysRetrievalPromise;
  };

  return {
    user: initialUser,
    accessToken: null,
    isLoading: false,
    isBootstrapping: true,
    isInitializingCrypto: false,
    sendReadReceipts: savedReadReceipts ? JSON.parse(savedReadReceipts) : true,
    hasRestoredKeys: false,
    isUnlocking: false,
    blockedUserIds: [],
    loginGeneration: 0,

    setHasRestoredKeys: async (_hasKeys) => set({ hasRestoredKeys: await hasStoredKeys() }),
    setAccessToken: (token) => set({ accessToken: token }),
    setReadReceipts: (value) => {
      set({ sendReadReceipts: value });
      localStorage.setItem('sendReadReceipts', JSON.stringify(value));
    },

    tryAutoUnlock: async () => {
      let autoUnlockKey: string | undefined | null = null;
      let encryptedKeys: string | undefined | null = null;
      try {
        autoUnlockKey = await getDeviceAutoUnlockKey();
        encryptedKeys = await getEncryptedKeys();
      } catch (e) {
        // Reading the stored auto-unlock material failed — treat as "nothing to
        // unlock", but surface the reason so it isn't a silent dead-end.
        console.warn('[tryAutoUnlock] Failed to read stored unlock material:', e);
        return false;
      }

      // Normal path: no stored auto-unlock material → user must unlock manually.
      // This is expected (e.g. fresh device), so no warning/toast here.
      if (!autoUnlockKey || !encryptedKeys) {
        return false;
      }

      set({ isInitializingCrypto: true });
      try {
        const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');
        const result = await retrievePrivateKeys(encryptedKeys, autoUnlockKey);
        if (result.success) {
          privateKeysCache = result.keys;
          set({ hasRestoredKeys: true });
          await setDeviceAutoUnlockReady(true);

          import('./auth').then(({ setupAndUploadPreKeyBundle }) => {
            setupAndUploadPreKeyBundle().catch(e => console.warn("[Auto-Heal] Failed to upload keys:", e));
          });

          return true;
        }
        // Decrypt failed (wrong/corrupted key) — give the user feedback instead of
        // leaving them stuck at the recovery modal with zero signal.
        const reason = result.reason ?? 'unknown';
        console.warn(`[tryAutoUnlock] Auto-unlock failed (decrypt): ${reason}`);
        toast.error(i18n.t('errors:auto_unlock_failed'), { id: 'auto-unlock-failed' });
        return false;
      } catch (e) {
        console.warn('[tryAutoUnlock] Error during auto-unlock:', e);
        toast.error(i18n.t('errors:auto_unlock_failed'), { id: 'auto-unlock-failed' });
        return false;
      } finally {
        set({ isInitializingCrypto: false });
      }
    },

    lockApp: async () => {
      // WIPE memory cache so decryption fails until unlocked
      clearPrivateKeyMaterial();
      set({ hasRestoredKeys: false });
      
      // Wipe auto-unlock key USER AKTIF saja (scoped per user, [FIX #5])
      const { clearKeys, setDeviceAutoUnlockReady } = await import('@lib/keyStorage');
      await clearKeys();
      await setDeviceAutoUnlockReady(false);
    },

    setDecryptedKeys: async (keys: RetrievedKeys) => {
      // Seed baru = keypair baru; jangan pakai cache identitas lama.
      pqEncryptionKeyPairCache = null;
      pqSignedPreKeyPairCache = null;
      privateKeysCache = keys;
      set({ hasRestoredKeys: true });
      await setDeviceAutoUnlockReady(true);
      
      import('./auth').then(({ setupAndUploadPreKeyBundle }) => {
        setupAndUploadPreKeyBundle().catch(e => console.warn("[Auto-Heal] Failed to upload keys:", e));
      });
    },

    bootstrap: async (force = false) => {
      if (!force && get().accessToken && get().user) {
        set({ isBootstrapping: false });
        return;
      }

      set({ isBootstrapping: true });
      try {
        const ok = await get().silentRefresh();
        if (ok) {
          const me = await authFetch<User>("/api/users/me");
          set({ user: me, hasRestoredKeys: await hasStoredKeys() });
          localStorage.setItem("user", JSON.stringify(me));

          await get().tryAutoUnlock();
          get().loadBlockedUsers();

          // [NEW] Process Subscription Alerts (Option 1 & 3)
          if (me.systemAlert) {
            import('@utils/systemAlerts').then(m => m.processSystemAlert(me));
          }

          // Prefetch lazy chunks di latar belakang agar tidak blink saat dipakai.
          prefetchAppChunks();
        } else if (getLastRefreshFailureKind() === 'auth') {
          // [PERF 2026-12-07] `silentRefresh()` sudah menembak POST /refresh dan
          // server menjawab 401/403 (sesi memang tidak ada). Probe fallback di
          // bawah PASTI 401 juga — jalur tanpa sesi tidak perlu round trip itu.
          // State akhirnya identik: outer catch membersihkan sesi lokal.
          throw new ApiError(401, 'No session');
        } else {
          // FALLBACK: refresh bisa gagal secara transien (network/race) sementara
          // cookie akses `at` masih valid. Jangan langsung logout — coba validasi
          // sesi langsung. Hanya logout jika sesi memang sudah tidak berlaku.
          // Status asli dipertahankan: outer catch memakainya untuk membedakan
          // sesi mati (401/403) dari gangguan jaringan.
          const me = await api<User>("/api/users/me");
          set({ user: me, hasRestoredKeys: await hasStoredKeys() });
          localStorage.setItem("user", JSON.stringify(me));
          await get().tryAutoUnlock();
          get().loadBlockedUsers();
          prefetchAppChunks();
        }
      } catch (error: unknown) {
        // Kasus normal saat berkunjung tanpa sesi — debug, bukan error
        console.debug("Bootstrap failed (No session):", error instanceof Error ? error.message : error);

        // [BUGFIX 2026-10-18] Jangan hapus sesi lokal saat kegagalan bersifat
        // TRANSIEN (offline/timeout/5xx). Dulu bootstrap menghapus `user` +
        // localStorage pada kegagalan APA PUN, sehingga satu gangguan jaringan
        // saat reload memaksa login ulang padahal `rt` masih 30 hari.
        const status = (error as { status?: unknown } | null)?.status;
        const transient =
          status === undefined || status === null || status === 0 ||
          (typeof status === 'number' && status >= 500) ||
          lastRefreshFailureKind === 'transient';
        if (transient && (get().user || localStorage.getItem("user"))) {
          console.warn('[Bootstrap] Gangguan jaringan — sesi lokal dipertahankan, coba lagi nanti.');
          set({ isBootstrapping: false });
          return;
        }

        clearPrivateKeyMaterial();
        set({ user: null, accessToken: null, blockedUserIds: [] });
        clearAuthCookies();
        localStorage.removeItem("user");
      } finally {
        set({ isBootstrapping: false });
      }
    },

    login: async (usernameHash, password, restoredNotSynced = false) => {

      clearPrivateKeyMaterial();
      set({ isInitializingCrypto: true });

      try {
        let newPqPublicKey: string | undefined = undefined;
        let newSigningKeyV2: string | undefined = undefined;
        let newEncryptedPrivateKey: string | undefined = undefined;

        // Cek apakah user sudah punya kunci lokal (misal: Device lama tapi sesi expired)
        const alreadyHasKeys = await hasStoredKeys();
        const existingDeviceId = localStorage.getItem('deviceId') || undefined;
        
        if (alreadyHasKeys && !restoredNotSynced) {
            const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');
            const localEncryptedKeys = await getEncryptedKeys();
            if (!localEncryptedKeys) throw new Error("Local keys missing unexpectedly.");

            const result = await retrievePrivateKeys(localEncryptedKeys, password);
            if (result.success && result.keys) {
                const { getSodiumLib } = await import('@utils/crypto');
                const sodium = await getSodiumLib();
                
                // Regenerate public keys from decrypted private keys for server sync
                const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(result.keys.pqEncryption);
                
                newPqPublicKey = sodium.to_base64(pqEncryptionKeyPair.publicKey, sodium.base64_variants.URLSAFE_NO_PADDING);
                newSigningKeyV2 = sodium.to_base64(mlDsaGetPublicKey(result.keys.signingV2), sodium.base64_variants.URLSAFE_NO_PADDING);
                newEncryptedPrivateKey = localEncryptedKeys;
            } else {
                throw new Error("Invalid password for local keys. Please recover your account.");
            }
        } else if (restoredNotSynced) {
            // Restored from phrase, but not synced to server yet
            const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');
            const localEncryptedKeys = await getEncryptedKeys();
            if (!localEncryptedKeys) throw new Error("Local keys missing unexpectedly after restore.");

            const result = await retrievePrivateKeys(localEncryptedKeys, password);
            if (result.success && result.keys) {
                const { getSodiumLib } = await import('@utils/crypto');
                const sodium = await getSodiumLib();
                
                const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(result.keys.pqEncryption);
                
                newPqPublicKey = sodium.to_base64(pqEncryptionKeyPair.publicKey, sodium.base64_variants.URLSAFE_NO_PADDING);
                newSigningKeyV2 = sodium.to_base64(mlDsaGetPublicKey(result.keys.signingV2), sodium.base64_variants.URLSAFE_NO_PADDING);
                newEncryptedPrivateKey = localEncryptedKeys;
            } else {
                throw new Error("Failed to read restored keys. Please restore your account again.");
            }
        }

        // Call API
        const fingerprint = await getBrowserFingerprint();
        // BUGFIX: login sebelumnya HANYA mengirim fingerprint — tanpa installationId
        // server tidak bisa mengenali perangkat yang sama → selalu dianggap device baru
        // dan modal recovery muncul setiap login ulang.
        const { getPersistentInstallationId } = await import('@utils/fingerprint');
        const installationId = await getPersistentInstallationId();
        const res = await api<{ user: User; accessToken: string; encryptedPrivateKey?: string; deviceId?: string }>("/api/auth/login", {
          method: "POST",
          headers: { 'X-Nyx-Fingerprint': fingerprint, 'X-Nyx-Installation-Id': installationId },
          body: JSON.stringify({ 
              usernameHash, 
              password,
              deviceName: getDeviceName(),
              deviceId: existingDeviceId,
              pqPublicKey: newPqPublicKey,
              signingKeyV2: newSigningKeyV2,
              encryptedPrivateKey: newEncryptedPrivateKey
          }),
        });

        // ✅ SET SESSION IMMEDIATELY (Allows navigation to migration pages)
        // isUnlocking: true menahan modal "New Device Detected" selama dekripsi
        // kunci berjalan — mencegah modal flash ~2-4 detik di device yang sama.
        set({ 
          accessToken: res.accessToken, 
          user: res.user, 
          hasRestoredKeys: false, // Baseline as false, will be checked below
          isUnlocking: true,
          blockedUserIds: [],
          loginGeneration: get().loginGeneration + 1,
        });
        localStorage.setItem("user", JSON.stringify(res.user));

        try {
          // [FIX] Identity Persistence
          // 1. Always save deviceId if server provides it (recovery fallback)
          if (res.deviceId) {
             localStorage.setItem('deviceId', res.deviceId);
          }

          // 2. Only adopt server keys if we don't have local keys
          // This prevents overwriting existing IDB data on same device
          if (res.encryptedPrivateKey && !alreadyHasKeys) {
            // Auto-unlock key + migrasi at-rest sengaja TIDAK di sini: keduanya
            // butuh masterSeed, yang baru ada setelah `retrievePrivateKeys` di
            // bawah. Ditulis sekali saja di jalur sukses dekripsi.
            await saveEncryptedKeys(res.encryptedPrivateKey);
          }

          const hasKeysNow = await hasStoredKeys();

          // CHECK: If we still don't have local keys, this is a "Blind Login" on a new device.
          if (!hasKeysNow) {
              get().loadBlockedUsers();
              connectSocket();
              throw new Error("IDENTITY_RECOVERY_REQUIRED");
          }

          // FIX 2: Buka kunci MENGGUNAKAN data yang baru saja disave
          if (hasKeysNow) {
            try {
              const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');
              const storedEncryptedKeys = await getEncryptedKeys();
              if (storedEncryptedKeys) {
                  const result = await retrievePrivateKeys(storedEncryptedKeys, password);

                  if (result.success) {
                    privateKeysCache = result.keys;
                    // Persist for auto-unlock
                    await saveDeviceAutoUnlockKey(password);
                    await setDeviceAutoUnlockReady(true);
                  } else {
                    throw new Error(`Login successful, but failed to decrypt keys: ${result.reason}`);
                  }
              }
            } catch (e) {
              console.error("Failed to decrypt keys on login:", e);
              toast.error(i18n.t('errors:could_not_decrypt_your_stored_keys_pleas', 'Could not decrypt your stored keys. Please restore your account if the password has changed.'));
            }
          }

          // [docs/30 §30.5 WS-A] Identifier mentah disimpan ter-seal (scoped per
          // user) agar upload bundle bisa melampirkannya — lihat keyStorage.
          // [BUG 2026-12-06] Harus SETELAH blok dekripsi di atas: `saveKtIdentifier`
          // menyegel nilainya dengan masterSeed, jadi memanggilnya sebelum
          // `retrievePrivateKeys` membuat identifier dilewati diam-diam
          // (`AtRestSealUnavailableError`) dan mencetak peringatan di setiap
          // login dari tab baru. Sama seperti jalur register.
          await saveKtIdentifier(usernameHash, res.user.id);

          // NOW set hasRestoredKeys, so App.tsx connects socket only after crypto is ready
          set({ user: res.user, accessToken: res.accessToken, hasRestoredKeys: hasKeysNow, blockedUserIds: [] });
          localStorage.setItem("user", JSON.stringify(res.user));

          get().loadBlockedUsers();
          prefetchAppChunks();

          if (restoredNotSynced) {
            try { await setupAndUploadPreKeyBundle(); } catch(e) { console.error("Failed to sync restored keys:", e); }
          } else if (get().hasRestoredKeys) {
            setupAndUploadPreKeyBundle().catch(e => console.error("Failed to upload pre-key bundle on login:", e));
          } else {
            toast("To enable secure messaging, restore your account from your recovery phrase in Settings.", { duration: 7000 });
          }
        } finally {
          // State settle — modal recovery (Login.tsx) baru boleh memutuskan muncul
          set({ isUnlocking: false });
        }

        try { await resetOneTimePreKeys(); } catch (e) { console.error("Reset OTPK failed:", e); }
        connectSocket();
      } catch (error: unknown) {
        console.error("Login error:", error);
        // [FIX] Don't wipe the session if we are just missing local keys.
        // The user is authenticated but needs to recover their identity.
        if (error instanceof Error && error.message === "IDENTITY_RECOVERY_REQUIRED") {
            throw error;
        }
        set({ user: null, accessToken: null });
        throw error;
      } finally {
        set({ isInitializingCrypto: false });
      }
    },

    registerAndGeneratePhrase: async ({ encryptedProfile, usernameHash, password, turnstileToken }) => {
      set({ isInitializingCrypto: true });
      try {
        const { registerAndGenerateKeys, retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');
        const {
          pqEncryptionPublicKeyB64,
          signingPublicKeyV2B64,
          encryptedPrivateKeys,
          phrase
        } = await registerAndGenerateKeys(password);

        const { getFullDeviceIdentity } = await import('@utils/fingerprint');
        const { fingerprint, installationId } = await getFullDeviceIdentity();
        // [docs/30 §30.12 WS-H] Bila server meminta bukti perangkat (kebijakan
        // operator, atau heuristik burst sybil per-jaringan), jalankan upacara
        // WebAuthn lalu kirim ulang pendaftaran SEKALI bersama buktinya. Bila
        // tetap ditolak, akun tidak dibuat — kita tampilkan alasan yang jelas.
        const registerOnce = (attestation?: RegistrationAttestation, unattested = false) =>
          api<{ accessToken: string; user: User; deviceId?: string; attestationTier?: string | null }>("/api/auth/register", {
            method: "POST",
            headers: {
              'X-Nyx-Fingerprint': fingerprint,
              'X-Nyx-Installation-Id': installationId
            },
            body: JSON.stringify({
              usernameHash,
              password,
              encryptedProfile,
              pqPublicKey: pqEncryptionPublicKeyB64,
              signingKeyV2: signingPublicKeyV2B64,
              encryptedPrivateKeys,
              deviceName: getDeviceName(),
              turnstileToken,
              ...(attestation ? { attestation } : {}),
              // [WS-H] Perangkat tanpa authenticator sama sekali: server hanya
              // menerimanya bila ABUSE_ATTESTATION_ALLOW_UNATTESTED=on. Tanpa itu
              // server tetap 428 dan user melihat pesan "perlu perangkat".
              ...(unattested ? { attestationUnavailable: true } : {})
            }),
          });

        let res: Awaited<ReturnType<typeof registerOnce>>;
        try {
          res = await registerOnce();
        } catch (error) {
          if (!isAttestationRequiredError(error)) throw error;
          try {
            res = await registerOnce(await createRegistrationAttestation());
          } catch (attestationError) {
            // Perangkat yang TIDAK punya authenticator (desktop Linux tanpa
            // Touch ID/Windows Hello dan tanpa security key) tidak bisa
            // menyelesaikan upacara. Bila operator mengizinkan akun tanpa
            // attestation, coba sekali lagi dengan penanda `attestationUnavailable`:
            // akun dibuat `isVerified=false` (sandbox tetap aktif), jadi ini
            // bukan verifikasi yang dilewati diam-diam. Pembatalan user
            // (NotAllowedError) TIDAK lewat jalur ini — mereka diminta mengulang.
            if (!isDeviceUnattestableError(attestationError)) {
              toast.error(i18n.t(
                `errors:${attestationErrorKey(attestationError)}`,
                'Registration was rejected: this device could not provide the required hardware attestation.'
              ));
              throw attestationError;
            }
            try {
              res = await registerOnce(undefined, true);
            } catch (unattestedError) {
              toast.error(i18n.t(
                `errors:${attestationErrorKey(attestationError)}`,
                'Registration requires device verification, which this device cannot provide.'
              ));
              throw unattestedError;
            }
          }
        }

        if (res.deviceId) {
           localStorage.setItem('deviceId', res.deviceId);
        }

        // [FIX #5] identitas harus ter-set SEBELUM menulis auto-unlock key —
        // di register, user belum ada di store/localStorage saat titik ini.
        setAutoUnlockIdentity(res.user.id);
        await saveEncryptedKeys(encryptedPrivateKeys);

        // [BUG 2026-12-06] Dekripsi SEBELUM `saveDeviceAutoUnlockKey`: fungsi itu
        // menjalankan migrasi at-rest (keychain + ShadowVault) yang menyegel nilai
        // dengan masterSeed, dan di register masterSeed baru ada setelah kunci
        // privat didekripsi. Urutan lama memicu `AtRestSealUnavailableError`
        // ("masterSeed belum tersedia") di setiap registrasi. Jalur login sudah
        // memakai urutan ini (`pages/Login.tsx`).
        try {
          const result = await retrievePrivateKeys(encryptedPrivateKeys, password);
          if (result.success) privateKeysCache = result.keys;
        } catch (_e) {}

        await saveDeviceAutoUnlockKey(password);
        await setDeviceAutoUnlockReady(true);
        set({ hasRestoredKeys: true });

        // [docs/30 §30.5 WS-A] Simpan identifier mentah untuk lampiran log di
        // upload bundle berikutnya. userId eksplisit: `pendingIdentity` di atas
        // milik auto-unlock key dan tidak boleh dikonsumsi oleh pemanggil lain.
        // Harus SETELAH `retrievePrivateKeys`: `saveKtIdentifier` menyegel nilai
        // dengan masterSeed, dan di register masterSeed baru ada setelah kunci
        // privat didekripsi — kalau dipanggil lebih awal, identifier dilewati
        // diam-diam (`AtRestSealUnavailableError`) dan bundle pertama tidak
        // membawa `usernameHash`.
        await saveKtIdentifier(usernameHash, res.user.id);

        set({ user: res.user, accessToken: res.accessToken, loginGeneration: get().loginGeneration + 1 });
        localStorage.setItem("user", JSON.stringify(res.user));

        setupAndUploadPreKeyBundle().catch(e => console.error("Failed to upload initial pre-key bundle:", e));
        prefetchAppChunks();

        return { phrase, userId: res.user.id };
        } finally {
        set({ isInitializingCrypto: false });
      }
    },

    logout: async () => {
      // Push bersifat pelengkap: kegagalannya TIDAK BOLEH membatalkan pencabutan
      // sesi. `getSubscription()` melempar di Firefox (`AbortError`), dan dulu
      // lemparan itu membuat `POST /api/auth/logout` tidak pernah dikirim —
      // cookie refresh HttpOnly `rt` hanya bisa dicabut server, jadi sesi tetap
      // hidup dan `/login` mengalihkan ke `/chat` (nightly run 42356420274).
      // Karena itu blok push dipisah dari blok POST dan tiap langkahnya dibatasi
      // waktu: `navigator.serviceWorker.ready` tidak pernah resolve bila service
      // worker tidak aktif (nightly run 2026-11-08).
      // [BUG 2026-11-12] Lebih buruk: saat `sw.js` GAGAL DIMUAT (build dev tidak
      // punya `sw.js`, hanya build PWA), WebKit MEMBEKUKAN main thread begitu
      // `navigator.serviceWorker` disentuh — penanda `mulai` tercetak, lalu tidak
      // ada apa pun lagi, termasuk timer pemutus (repro lokal Docker WebKit).
      // Batas waktu tidak menolong blok sinkron, jadi jalur push dijaga
      // `isPushSupported()`: di dev tidak ada langganan yang perlu dicabut,
      // `POST /api/auth/logout` tetap dikirim sehingga cookie `rt` hilang.
      let pushEndpoint: string | null = null;
      logoutMark('mulai');
      try {
        if (isPushSupported()) {
          const registration = await getReadyServiceWorker(1500);
          if (registration) {
            // [BUG 2026-11-11] `getSubscription()` juga bisa MENGGANTUNG (bukan
            // hanya melempar seperti di Firefox), jadi beri batas waktu.
            const subscription = await settleWithin(
              registration.pushManager.getSubscription(),
              "pushManager.getSubscription",
              3000,
            );
            pushEndpoint = subscription?.endpoint ?? null;
          }
        }
      } catch (e) {
        console.warn('Push subscription tidak bisa dibaca saat logout:', e);
      }
      logoutMark(`push selesai (endpoint ${pushEndpoint ? 'ada' : 'tidak ada'})`);

      try {
        logoutMark('POST /api/auth/logout');
        await settleWithin(
          api("/api/auth/logout", {
            method: "POST",
            ...(pushEndpoint ? { body: JSON.stringify({ endpoint: pushEndpoint }) } : {}),
          }),
          "POST /api/auth/logout",
          8000,
        );
        logoutMark('POST selesai');
        if (pushEndpoint) {
          // Best-effort: endpoint server sudah dihapus; unsubscribe lokal gagal
          // tidak boleh menghidupkan kembali sesi.
          const registration = await getReadyServiceWorker(1500);
          if (registration) {
            await registration.pushManager.getSubscription()
              .then((subscription) => subscription?.unsubscribe())
              .catch(() => {});
          }
        }
      } catch (e) { console.error("Logout error", e); } finally {
        clearAuthCookies();
        clearPrivateKeyMaterial();

        // [BUG 2026-11-11] State kritikal diubah LEBIH DULU; pembersihan
        // penyimpanan lokal menyusul dengan batas waktu. Di WebKit `logout()`
        // masih menggantung >30 dtk walau POST dan clearKeys sudah dibatasi
        // (nightly run 43005964808: `logout() tidak selesai dalam 30 dtk`,
        // cookie `rt` masih ada) — sisa await yang tak terbatas ada di
        // `clearKtStates()` + dynamic import modul. Logout adalah soft logout:
        // sesi server sudah dicabut, jadi UI tidak boleh ikut menggantung.
        localStorage.removeItem('user');
        set({ user: null, accessToken: null, hasRestoredKeys: false });
        try { disconnectSocket(); } catch (e) { console.warn('disconnectSocket saat logout gagal:', e); }
        useConversationStore.getState().reset();
        useMessageStore.getState().reset();
        logoutMark('reset state sinkron selesai');

        // Pembersihan Sesi (Soft Logout) - Tetap pertahankan data terenkripsi di IDB (Local-First).
        await settleWithin((async () => {
          logoutMark('pembersihan lokal mulai');
          // [FIX #5] clearKeys hanya menghapus slot auto-unlock milik user ini —
          // sesi unlock akun lain di tab yang sama tidak terganggu.
          await clearKeys();
          logoutMark('clearKeys selesai');
          // [docs/30 §30.5 WS-A] Identifier mentah ikut dibuang saat logout (slot
          // user ini saja). `lockApp` sengaja TIDAK menghapusnya: vault terkunci
          // membuat pembacaan gagal (null), dan nilai itu dibutuhkan lagi begitu
          // user membuka kunci tanpa login ulang.
          await clearKtIdentifier();
          logoutMark('clearKtIdentifier selesai');
          // [audit N7-04] State monitoring adalah turunan kontak akun ini, jadi
          // tidak boleh diwarisi akun berikutnya di perangkat yang sama.
          // [audit N8-03] Pin config TIDAK dihapus di sini: pin kini ber-PK per
          // akun (`ktConfigPinRowId`), sehingga isolasi lintas-akun tetap terjaga
          // sementara akun yang sama mempertahankan kontinuitas TOFU lintas sesi.
          // Menghapusnya membuat server bisa menukar `signatureKey` di sela
          // logout→login tanpa terdeteksi.
          logoutMark('clearKtStates mulai');
          const { clearKtStates } = await import('../lib/ktMonitoring');
          await clearKtStates();
          logoutMark('clearKtStates selesai');
          // [AUDIT privacy evidence] Bukti round-trip adalah milik akun ini;
          // akun berikutnya tidak boleh mewarisi status `active` dari cache/DB.
          const { clearPrivacyEvidence } = await import('../lib/privacyEvidence');
          await clearPrivacyEvidence();
          logoutMark('clearPrivacyEvidence selesai');
          const { clearReconnectTimer } = await import('./connection');
          clearReconnectTimer();
          logoutMark('clearReconnectTimer selesai');
          const { clearBlobCache } = await import('../utils/blobCache');
          clearBlobCache();
          logoutMark('clearBlobCache selesai');
        })(), "pembersihan sesi lokal", 10000);
        logoutMark('selesai');
      }
    },

    emergencyLogout: async () => {
      try {
        await api("/api/auth/logout-all", { method: "POST" }).catch((e) => console.error("Server kill failed:", e));
        
        // `isPushSupported()` sama seperti `logout()`: menyentuh
        // `navigator.serviceWorker` membekukan WebKit saat `sw.js` tidak ada
        // (build dev), dan blok itu sinkron sehingga `finally` pun tak tercapai.
        if (isPushSupported()) {
           const registration = await getReadyServiceWorker(1500);
           if (registration) {
             const subscription = await registration.pushManager.getSubscription();
             if (subscription) await subscription.unsubscribe();
           }
        }
      } catch (e) { 
        console.error("Emergency logout error", e); 
      } finally {
        clearAuthCookies();
        clearPrivateKeyMaterial();

        // Nuclear local wipe and redirect
        await executeLocalWipe('/login');

        set({ user: null, accessToken: null });
        disconnectSocket();
        const { clearBlobCache } = await import('../utils/blobCache');
        clearBlobCache();

        useConversationStore.getState().reset();
        useMessageStore.getState().reset();
      }
    },

    updateProfile: async (data) => {
      const updatedUser = await authFetch<User>('/api/users/me', {
        method: 'PUT',
        body: JSON.stringify(data),
      });
      set(state => {
        const newUser = { ...state.user!, ...updatedUser };
        localStorage.setItem("user", JSON.stringify(newUser));
        return { user: newUser };
      });
      toast.success(i18n.t('common:profile_updated', 'Profile updated!'));
    },

    updateSubscription: (tier: SubscriptionTier) => {
      set(state => {
        if (!state.user) return state;
        const newUser = { ...state.user, subscriptionTier: tier };
        localStorage.setItem("user", JSON.stringify(newUser));
        return { user: newUser };
      });
    },

    updateAvatar: async (avatar: File) => {
      const toastId = toast.loading(i18n.t('common:processing_avatar', 'Processing avatar...'));
      try {
        // [PRIVACY 2026-12-01] Avatar user ikut E2E: sanitasi (EXIF hilang) →
        // enkripsi → unggah ciphertext. Kunci masuk ke profil terenkripsi.
        const { uploadEncryptedAvatar } = await import('@lib/encryptedAvatar');
        toast.loading(i18n.t('common:uploading_to_cloud', 'Uploading to Cloud...'), { id: toastId });
        const uploaded = await uploadEncryptedAvatar(avatar, 'avatars');
        toast.success(i18n.t('common:avatar_uploaded', 'Avatar uploaded! (Profile update required)'), { id: toastId });
        return uploaded;
      } catch (e: unknown) {
        console.error(e);
        const sanitizeFailed = e instanceof Error && e.name === 'MediaSanitizationError';
        toast.error(
          sanitizeFailed
            ? i18n.t('errors:image_sanitization_failed', 'This image could not be cleaned before sending. Try a different image.')
            : i18n.t('errors:update_failed', { error: apiErrorText(e) }),
          { id: toastId },
        );
        throw e;
      }
    },

    async getMasterSeed() {
      const keys = await retrieveAndCacheKeys();
      return keys.masterSeed;
    },
    async getMasterSeedIfUnlocked() {
      // Cache dulu — jalur cepat setelah unlock/registrasi.
      if (privateKeysCache) return privateKeysCache.masterSeed;
      // Coba auto-unlock secara senyap; TIDAK menyentuh `keysRetrievalPromise`
      // bersama (supaya tidak mencuri hasil pemanggil yang memang boleh
      // memunculkan prompt).
      try {
        const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy');
        const autoUnlockKey = await getDeviceAutoUnlockKey();
        // Jangan sentuh storage kunci saat tidak ada auto-unlock: pemanggil bisa
        // sedang membuka SQLite itu sendiri (bootstrap kunci DB) → deadlock.
        if (!autoUnlockKey) return undefined;
        const encryptedKeys = await getEncryptedKeys();
        if (!encryptedKeys) return undefined;
        const result = await retrievePrivateKeys(encryptedKeys, autoUnlockKey);
        if (!result.success) return undefined;
        privateKeysCache = result.keys;
        return result.keys.masterSeed;
      } catch {
        return undefined;
      }
    },
    async getPqEncryptionKeyPair() {
      const keys = await retrieveAndCacheKeys();
      if (!keys.pqEncryption) throw new Error("PQ Encryption key missing");
      if (pqEncryptionKeyPairCache?.seed === keys.pqEncryption) {
        return pqEncryptionKeyPairCache.keyPair;
      }
      const { getSodiumLib } = await import('@utils/crypto');
      const sodium = await getSodiumLib();
      const keyPair = sodium.crypto_kem_xwing_seed_keypair(keys.pqEncryption) as PqKeyPair;
      pqEncryptionKeyPairCache = { seed: keys.pqEncryption, keyPair };
      return keyPair;
    },
    async getPqSignedPreKeyPair() {
      const keys = await retrieveAndCacheKeys();
      if (!keys.pqSignedPreKey) throw new Error("PQ Signed PreKey missing");
      if (pqSignedPreKeyPairCache?.seed === keys.pqSignedPreKey) {
        return pqSignedPreKeyPairCache.keyPair;
      }
      const { getSodiumLib } = await import('@utils/crypto');
      const sodium = await getSodiumLib();
      const keyPair = sodium.crypto_kem_xwing_seed_keypair(keys.pqSignedPreKey) as PqKeyPair;
      pqSignedPreKeyPairCache = { seed: keys.pqSignedPreKey, keyPair };
      return keyPair;
    },
    async getSigningV2KeyPair() {
      const keys = await retrieveAndCacheKeys();
      if (!keys.signingV2) return undefined;
      return { publicKey: mlDsaGetPublicKey(keys.signingV2), secretKey: keys.signingV2 };
    },
    setUser: (user) => {
      set({ user });
      localStorage.setItem("user", JSON.stringify(user));
    },

    blockUser: async (userId) => {
      const toastId = toast.loading(i18n.t('common:blocking_user', 'Blocking user...'));
      try {
        await authFetch(`/api/users/${userId}/block`, { method: 'POST' });
        toast.success(i18n.t('common:user_blocked', 'User blocked'), { id: toastId });
        set(state => ({ blockedUserIds: [...state.blockedUserIds, userId] }));
      } catch (error: unknown) {
        // Dulu `JSON.parse(String(details))` bisa melempar di dalam catch
        // (details objek) dan menyembunyikan error aslinya.
        toast.error(i18n.t('errors:block_failed', { error: apiErrorText(error) }), { id: toastId });
        throw error;
      }
    },

    unblockUser: async (userId) => {
      const toastId = toast.loading(i18n.t('common:unblocking_user', 'Unblocking user...'));
      try {
        await authFetch(`/api/users/${userId}/block`, { method: 'DELETE' });
        toast.success(i18n.t('common:user_unblocked_plain', 'User unblocked'), { id: toastId });
        set(state => ({ blockedUserIds: state.blockedUserIds.filter(id => id !== userId) }));
      } catch (error: unknown) {
        toast.error(i18n.t('errors:unblock_failed', { error: apiErrorText(error) }), { id: toastId });
        throw error;
      }
    },

    loadBlockedUsers: async () => {
      try {
        const blockedUsers = await authFetch<{ id: string }[]>('/api/users/me/blocked');
        const blockedIds = blockedUsers.map(user => user.id);
        set({ blockedUserIds: blockedIds });
      } catch (error) {
        console.error('Failed to load blocked users:', error);
      }
    },

    silentRefresh: async () => {
      // [BURNER GUEST] Sesi guest ephemeral: server sengaja TIDAK mempersist
      // refresh token guest (lihat issueTokens, role GUEST), jadi POST
      // /api/auth/refresh pasti 401 — dan jalur 401 itu memanggil
      // `clearAuthCookies`, mematikan cookie `at` yang masih sah. Akibatnya
      // guest kehilangan sesi beberapa ratus ms setelah dapat token, dan
      // `GET /api/auth/transport-ticket` ikut 401 → uplink burner tidak pernah
      // naik (ESTABLISHING_UPLINK selamanya). Guest memang tidak punya jalur
      // refresh: laporkan gagal tanpa menyentuh jaringan.
      const currentUser = get().user;
      if (currentUser?.role === 'GUEST' || currentUser?.id?.startsWith('guest_')) return false;

      if (refreshPromise) return refreshPromise;
      lastRefreshFailureKind = null;

      refreshPromise = (async () => {
        try {
          const { api } = await import('@lib/api');
          const { runExclusive } = await import('@lib/refreshLock');
          const { refreshWithRetry } = await import('@lib/refreshRetry');

          const doRefresh = async () => {
            // Retry hingga 3× — kegagalan refresh yang transien (network hiccup,
            // rotasi konkuren dari tab lain, dsb.) tidak boleh memaksa logout.
            // Berkat grace di server, menyajikan ulang rt yang baru dirotasi dalam
            // beberapa detik justru menghasilkan token baru (bukan revoke family).
            //
            // [ROBUSTNESS] RE-PROBE di dalam lock: menunggu mutex bisa makan
            // waktu; kalau tab lain menyelesaikan refresh selama kita antre
            // (>5s = di luar grace), POST kita membawa rt basi. Probe murah
            // tepat sebelum POST menutup celah itu.
            const data = await refreshWithRetry(async () =>
              runExclusive(async () => {
                try {
                  await api('/api/users/me');
                  return { accessToken: get().accessToken ?? undefined }; // tab lain sudah refresh → jangan POST
                } catch {
                  // Probe gagal → rt masih sah untuk kita → POST /refresh.
                }
                return await api<Record<string, unknown>>('/api/auth/refresh', {
                  method: 'POST',
                });
              }),
              3,
              400,
              (kind) => { lastRefreshFailureKind = kind; },
            );
            if (data && typeof data.accessToken === 'string') {
              set({ accessToken: data.accessToken });
              return true;
            }
            return false;
          };

          // Cross-tab single-flight refresh.
          //
          // Two tabs racing POST /refresh send the SAME `rt` cookie; the server
          // rotates it once and treats the second as a reuse attack → revokes the
          // whole session family (both tabs logged out). `runExclusive` already
          // serializes the POST via the Web Locks API (with a localStorage
          // fallback), but the *second* tab must NOT blindly fire its own POST
          // afterwards — by then its refresh token is stale and would re-trigger
          // reuse detection.
          //
          // So, we FIRST probe whether the session is already valid: a cheap
          // authenticated GET. If it succeeds (the cookie was rotated by another
          // tab — including a tab that refreshed > 5s ago, outside the server's
          // grace window) we skip our own POST /refresh entirely and report
          // success. Only on failure do we proceed with the actual refresh.
          //
          // [ROBUSTNESS] Probe sekarang TANPA SYARAT (dulu hanya di dalam cabang
          // Web Locks). Di browser tanpa Web Locks, dulu langsung POST /refresh:
          // kalau tab lain selesai me-refresh > 5s yang lalu (di luar grace),
          // POST kedua membawa rt basi → reuse-detection → revoke family. Probe
          // murah menutup kasus itu; grace 5s server menutup kasus
          // near-simultaneous yang tersisa.
          //
          // NOTE: we use the non-refreshing `api` (not `authFetch`) for the probe.
          // `authFetch` auto-invokes silentRefresh() on 401, which would recurse
          // into this same refreshPromise and deadlock inside the lock.
          try {
            await api('/api/users/me');
            return true; // session already valid → skip our own refresh
          } catch {
            // Probe gagal (at expired / network) → lanjut refresh di bawah.
          }
          if (typeof navigator !== 'undefined' && navigator.locks?.request) {
            return await navigator.locks.request('nyx-silent-refresh', async () => {
              try {
                await api('/api/users/me');
                return true; // pemegang lock sebelumnya sudah refresh → skip
              } catch {
                return await doRefresh();
              }
            });
          }

          // Fallback: no Web Locks support → original behavior unchanged.
          return await doRefresh();
        } finally {
          refreshPromise = null;
        }
      })();

      return refreshPromise;
    },  };
}, Object.is);
;

// [FIX #5] Ekspos store untuk keyStorage: scoping auto-unlock key per user
// butuh identitas user aktif tanpa import statis (menghindari cycle module).
// Harus SETELAH createWithEqualityFn selesai — reference di dalam initializer
// dievaluasi sebelum const selesai (TDZ → ReferenceError).
(globalThis as Record<string, unknown>).__nyxAuthStore = useAuthStore;

