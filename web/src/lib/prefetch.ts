// Prefetch chunk modul yang di-lazy-load (React.lazy + dynamic import) setelah
// user terautentikasi, supaya saat dipakai pertama kali tidak ada "blink"
// Suspense (loading screen) ataupun jeda (mis. context menu klik kanan).
//
// Dipanggil dari auth store (setelah login/registrasi/bootstrap sukses) dan
// berjalan di latar belakang dengan jeda + stagger agar tidak menyenggol aksi
// user yang sedang berlangsung.
//
// Aturan pemilihan (diukur dari pemakaian nyata, bukan tebakan):
//   - HOT  : muncul pada interaksi yang hampir pasti terjadi di setiap sesi chat.
//   - WARM : dibuka sesekali (pengaturan, grup, vault). Didahulukan setelah HOT.
//   - UTIL : helper kecil di jalur media/pesan.
// Yang TIDAK di-prefetch (sengaja, lihat komentar di bawah): fitur yang hanya
// dipicu sekali/oleh sebagian user dan berukuran besar.

// Tier 1 — dipakai hampir setiap sesi chat.
const HOT = [
  () => import('../components/ConfirmModal'),
  () => import('../components/ContextMenu'), // klik kanan / long-press pesan
  () => import('../components/Lightbox'), // buka gambar
  () => import('../components/UserInfoModal'), // klik avatar/nama
  () => import('../components/ChatInfoModal'),
  () => import('../components/SearchMessages'),
  () => import('../components/CommandPalette'),
];

// Tier 2 — dibuka sesekali; aman ditunda sampai idle berikutnya.
const WARM = [
  () => import('../pages/SettingsPage'),
  () => import('../pages/ProfilePage'),
  () => import('../pages/KeyManagementPage'),
  () => import('../pages/SessionManagerPage'),
  () => import('../pages/ConnectPage'),
  () => import('../components/GroupInfoPanel'),
  () => import('../components/UserInfoPanel'),
  () => import('../components/PasswordPromptModal'), // vault terkunci
  () => import('../components/CreateGroupChat'),
  () => import('../components/EditGroupInfoModal'),
  () => import('../components/StoryViewer'),
];

// Helper kecil yang dipakai jalur media/pesan.
const UTILITIES = [
  () => import('../lib/opfsStorage'),
  () => import('../utils/blobCache'),
  () => import('../utils/safetyNumber'),
  () => import('../utils/systemAlerts'),
  () => import('dompurify'), // sanitasi SVG saat media dibuka
];

// Tidak di-prefetch, dengan alasan:
//  - html5-qrcode (~370 KB): hanya untuk scan QR link-device.
//  - ../lib/webrtc: hanya saat panggilan dimulai.
//  - @simplewebauthn/browser: hanya di halaman register/login (sebelum prefetch).
//  - ../pages/AdminDashboard: hanya admin.
//  - ../pages/BurnerChat: mode burner, fitur terpisah.
//  - ../components/DynamicIsland: dirender di shell, sudah ikut termuat sendiri.
//  - ../components/CallOverlay, CreateStoryModal, OnboardingTour, SystemInitModal:
//    sekali pakai / sangat jarang, dan CallOverlay menarik modul WebRTC.

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

/**
 * Prefetch hanya masuk akal kalau koneksi tidak mahal. Di Data Saver atau
 * 2G/slow-2G, unduhan latar belakang justru memperlambat aksi user.
 */
export function shouldPrefetch(): boolean {
  if (typeof navigator === 'undefined') return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!connection) return true;
  if (connection.saveData) return false;
  const type = connection.effectiveType;
  return type !== 'slow-2g' && type !== '2g';
}

let prefetched = false;

export function prefetchAppChunks(delayMs = 2000): void {
  if (prefetched) return;
  if (!shouldPrefetch()) return;
  prefetched = true;

  const all = [...HOT, ...WARM, ...UTILITIES];

  const step = (index: number) => {
    if (index >= all.length) return;
    const batch = all.slice(index, index + 3);
    Promise.allSettled(batch.map((load) => load().catch(() => {}))).then(() => {
      const next = index + 3;
      const schedule = (cb: () => void) => {
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(cb, { timeout: 2000 });
        } else {
          setTimeout(cb, 400);
        }
      };
      schedule(() => step(next));
    });
  };

  const start = () => step(0);
  if (typeof requestIdleCallback === 'function') {
    // Mulai saat browser idle; pastikan tetap jalan walau tidak ada idle.
    requestIdleCallback(start, { timeout: delayMs });
  } else {
    setTimeout(start, delayMs);
  }
}
