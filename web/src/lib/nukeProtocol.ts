import { isPlainObject } from '@utils/typeGuards';
import { closeDatabaseConnection } from './keychainDb';
import { clientVersionHeaders } from './clientVersion';

/**
 * NUCLEAR LOCAL WIPE
 * Obliterates all traces of the user from this browser.
 * This is used for Panic Password, Emergency Eject, and Account Deletion.
 */
export const executeLocalWipe = async (redirectUrl: string = '/') => {
  try {
    console.warn("INITIATING NUCLEAR LOCAL WIPE...");

    // 0.0a Hapus objek backup awan milik akun (best-effort).
    // WAJIB sebelum sesi dimatikan: endpoint `DELETE /api/backup` butuh sesi
    // hidup (cookie HttpOnly), jadi setelah `logout-all` di langkah 0.0 objek
    // itu tidak bisa dihapus lagi dan tetap tinggal di R2 — blob-nya opaque,
    // tetapi "wipe menyeluruh" yang meninggalkan salinan di awan adalah klaim
    // yang menyesatkan. Gagal (offline / belum pernah upload / akun sandbox)
    // tidak menghentikan wipe lokal.
    try {
      const { deleteCloudBackup } = await import('./backupTransport');
      await deleteCloudBackup();
    } catch (_e) {
      // Tidak ada backup awan / sesi sudah mati / offline — lanjutkan wipe.
    }

    // 0.0 Matikan sesi di SERVER dulu (best-effort). Cookie `at`/`rt` HttpOnly
    // tidak bisa dihapus dari document.cookie — tanpa ini access token tetap valid
    // ~15 menit setelah wipe, sehingga "obliterate" tidak benar-benar total.
    try {
      // [R2] Jalur ini tidak lewat `api()`, jadi header versi dikirim eksplisit —
      // tanpa itu klien terlalu tua tidak bisa mematikan sesinya di server saat
      // wipe (cookie HttpOnly tetap valid ~15 menit).
      const csrfRes = await fetch('/api/csrf-token', {
        credentials: 'include',
        headers: clientVersionHeaders()
      });
      const csrfData = await csrfRes.json().catch(() => null) as { csrfToken?: string } | null;
      await fetch('/api/auth/logout-all', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...clientVersionHeaders(),
          'CSRF-Token': csrfData?.csrfToken ?? '',
          'x-nyx-installation-id': localStorage.getItem('nyx_installation_id') ?? ''
        }
      });
    } catch (_e) {
      // Session kill gagal (mungkin sudah logout / offline) — lanjutkan wipe lokal
    }

    // 0. Close active connections to release the file lock
    await closeDatabaseConnection().catch(() => {});

    // 0.5 Revoke all in-memory blob: URLs (decrypted media cache)
    try {
      const { clearBlobCache } = await import('@utils/blobCache');
      clearBlobCache();
    } catch (_e) {}

    // 0.55 Matikan state braid v2 yang tertahan debounce DAN barisnya.
    // Baris `nyx_spqr_state_v1:*` ikut terhapus bersama IndexedDB, tapi antrean
    // tulis di memori harus dimatikan lebih dulu — kalau tidak, satu tulis
    // 250 ms terakhir bisa menghidupkan kembali state ratchet setelah wipe.
    try {
      const { clearSpqrStates } = await import('./spqrState');
      await clearSpqrStates();
    } catch (_e) {}

    // 0.56 Hapus jangkar + head peer gossip KT (`docs/30` §30.5 tahap C).
    // Baris `ktGossip` ikut terhapus bersama IndexedDB, tapi **cache RAM** harus
    // dikosongkan lebih dulu — kalau tidak, jalur kirim masih bisa menyisipkan
    // `ktG` dalam jendela sebelum reload (dan head sesi lama ikut terbawa).
    try {
      const { clearKtGossip } = await import('./ktGossip');
      await clearKtGossip();
    } catch (_e) {}

    // 0.6 Wipe OPFS (encrypted attachment cache)
    try {
      const { wipeOPFS } = await import('./opfsStorage');
      await wipeOPFS();
    } catch (_e) {}

    // 0.7 Kosongkan lalu tutup vault IDB bootstrap, BARU SETELAH pembersihan
    // yang memakai SQLite (0.55/0.56) selesai.
    //
    // Dua kegagalan yang dicegah di sini, keduanya nyata di CI:
    // - `clearSpqrStates()`/`clearKtGossip()` membuka SQLite, dan kunci SQLite
    //   dibaca dari vault ini; menutup vault lebih awal membuat keduanya gagal
    //   sekaligus MEMBUKA KEMBALI koneksi vault (`opening` di-memoize), yang
    //   lalu memblokir `deleteDatabase('nyx-key-vault')`.
    // - `deleteDatabase` yang terblokir hanya memicu `onblocked`; kalau handler
    //   itu me-reload halaman sebelum langkah 1b, `localStorage` (berisi
    //   `nyx_installation_id` cadangan) dan vault lama selamat — persis
    //   kegagalan `installation id tidak berubah` di `panic.spec.ts`.
    //
    // `clear()` menjamin isi vault (panic hash, installation id, kunci ter-seal)
    // hilang lebih dulu, `closeKeyVault()` membuat penghapusan DB benar-benar
    // berjalan tanpa menunggu navigasi.
    try {
      const { keyVault, closeKeyVault } = await import('./storage/idbKv');
      await keyVault.clear();
      await closeKeyVault();
    } catch (_e) {
      // Vault belum pernah dibuka / IDB tidak tersedia — tidak ada yang perlu ditutup.
    }

    // 1. Kumpulkan nama IndexedDB yang dikenal. Penghapusannya di langkah 3,
    // setelah identitas lokal dibersihkan — daftar ini masih perlu membaca
    // `localStorage['user']`, jadi tidak boleh setelah langkah 2.
    const databases = ['nyx_offline_queue', 'nyx_shadow_vault', 'NyxUnifiedDB', 'nyx_keychain', 'NyxDB'];
    
    // Get correct keychain DB name from local storage if available
    try {
        const savedUser = localStorage.getItem("user");
        if (savedUser) {
            const _parsedUser = JSON.parse(savedUser); const user = isPlainObject(_parsedUser) ? _parsedUser : null;
            if (user?.id) {
                databases.push(`keychain-db-${user.id}`);
            }
        }
    } catch (_e) {}
    
    // Try to get dynamic list if supported by browser
    if (window.indexedDB && window.indexedDB.databases) {
        try {
            const dbs = await window.indexedDB.databases();
            dbs.forEach(db => { if (db.name) databases.push(db.name); });
        } catch (_e) {}
    }

    // 2. Wipe identitas lokal SEBELUM `deleteDatabase`. Penghapusan DB bisa
    // terblokir koneksi lain (worker, tab lain) dan baru selesai setelah halaman
    // ini pergi; kalau `localStorage` (berisi `nyx_installation_id` cadangan)
    // baru dihapus sesudahnya, reload apa pun di tengah jalan menghidupkan
    // kembali sesi lama — persis kegagalan `installation id tidak berubah`.
    // 2a. Bio Vault (WebAuthn PRF Storage) — semua credential (map v2 + legacy)
    import('./biometricUnlock').then(m => m.clearAllBioVaults()).catch(() => {
      localStorage.removeItem('nyx_bio_vault_v2');
      localStorage.removeItem('nyx_bio_vault');
    });

    // 2b. Local & Session Storage completely
    localStorage.clear();
    sessionStorage.clear();

    // 2c. Cookies (access/refresh token & CSRF) — semua domain & path yang relevan
    try {
      const cookieNames = document.cookie.split(';').map(c => c.split('=')[0]?.trim()).filter(Boolean);
      for (const name of cookieNames) {
        for (const domain of ['', 'nyx-app.my.id', '.nyx-app.my.id']) {
          const domainPart = domain ? `; domain=${domain}` : '';
          document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domainPart}`;
        }
      }
    } catch (_e) {}

    // 3. Deduplicate and delete. `onblocked` TIDAK me-reload halaman: reload di
    // tengah wipe membatalkan sisa langkah (SW, cache, redirect) dan dulu
    // membuat identitas lama hidup lagi. Penghapusan yang tertahan selesai
    // sendiri saat `location.replace` di akhir menutup halaman ini.
    const uniqueDbs = Array.from(new Set(databases));
    for (const dbName of uniqueDbs) {
      console.log(`[Nuke] Deleting DB: ${dbName}`);
      const req = indexedDB.deleteDatabase(dbName);
      req.onblocked = () => {
          console.warn(`[Nuke] Database ${dbName} masih dipakai; penghapusan selesai saat halaman ditutup.`);
      };
    }

    // 4. Unregister all Service Workers (removes PWA traces and caches)
    // [BUG 2026-11-12] Di build dev tidak ada SW yang terdaftar (registrasi
    // dilewati) dan menyentuh `navigator.serviceWorker` membekukan WebKit —
    // wipe lalu menggantung sebelum redirect. Produksi tetap membersihkannya.
    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const registration of registrations) {
        await registration.unregister();
      }
    }

    // 5. Wipe Cache Storage API
    if ('caches' in window) {
      const cacheNames = await caches.keys();
      for (const name of cacheNames) {
        await caches.delete(name);
      }
    }

    console.warn("LOCAL WIPE COMPLETE.");

    // 6. Hard Redirect to self-destruct current memory context
    window.location.replace(redirectUrl);
  } catch (e) {
    // Fallback to aggressive reload anyway
    console.error("Nuke partially failed, forcing reload:", e);
    window.location.replace(redirectUrl);
  }
};