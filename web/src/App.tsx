// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { BrowserRouter, Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { useEffect, useState, useCallback, useRef, Suspense, lazy } from 'react';
import { Toaster, useToasterStore, toast } from 'react-hot-toast';
import { FiLogOut, FiSettings } from 'react-icons/fi';
import { MotionConfig, motion } from 'framer-motion';

// Lazy Loaded Pages (DIBERSIHKAN: LandingPage, HelpPage, PrivacyPage dihapus)
const Login = lazy(() => import('./pages/Login'));
const Register = lazy(() => import('./pages/Register'));
const Restore = lazy(() => import('./pages/Restore'));
const Chat = lazy(() => import('./pages/Chat'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const KeyManagementPage = lazy(() => import('./pages/KeyManagementPage'));
const SessionManagerPage = lazy(() => import('./pages/SessionManagerPage'));
const PrivacyStatusPage = lazy(() => import('./pages/PrivacyStatusPage'));
const ProfilePage = lazy(() => import('./pages/ProfilePage'));
const AdminDashboard = lazy(() => import('./pages/AdminDashboard'));
const ConnectPage = lazy(() => import('./pages/ConnectPage'));
// [LINK 2026-10-18] Halaman perangkat baru yang memindai QR dari perangkat lama.
const LinkDevicePage = lazy(() => import('./pages/LinkDevicePage'));
// [docs/35 residual] Harness benchmark perangkat; isinya menolak jalan kecuali
// build dev / VITE_PQ_BENCH=1, jadi route ini aman ada di bundle default.
const PqDeviceBenchPage = lazy(() => import('./pages/PqDeviceBenchPage'));
const UsernameLinkPage = lazy(() => import('./pages/UsernameLinkPage'));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'));
const BurnerChat = lazy(() => import('./pages/BurnerChat'));

/**
 * Rute halaman burner guest. Link invite dibuat sebagai `/drop/#<payload>`
 * (`store/burner.ts`), jadi `location.pathname` sampai sebagai `/drop/` —
 * perbandingan `=== '/drop'` membuat guest dianggap bukan halaman burner:
 * bootstrap akun ikut jalan (membersihkan cookie `at` + `user` milik guest)
 * dan `disconnectSocket()` memutus uplink burner. Normalisasi dulu.
 */
const isDropRoute = (pathname: string) => pathname.replace(/\/+$/, '') === '/drop';

// Components — modal global di-LAZY (hanya diunduh & dimount saat dibutuhkan).
// Sebelumnya eager import membengkakkan main bundle (CallOverlay, CommandPalette, dll).
import ProtectedRoute from './components/ProtectedRoute';
import ErrorBoundary from './components/ErrorBoundary';
import PrivacyCloak from './components/PrivacyCloak';
import { Spinner } from './components/Spinner';
import { markPushVerified } from '@lib/pushVerifyState';
import { SystemBanner } from './components/SystemBanner';
import { MaintenancePage } from './pages/MaintenancePage';
import { ServerDownPage } from './pages/ServerDownPage'; // statis (bukan lazy): harus bisa tampil saat server mati
// [R2 2026-10-27] Layar gerbang versi klien (426). Statis dengan alasan yang sama:
// ia harus tampil justru ketika request API sedang ditolak.
import { ClientVersionRequiredPage } from './pages/ClientVersionRequiredPage';
import { reportKtAvailable, reportKtUnavailable } from './lib/ktAvailability';
import { api } from './lib/api';
import { applyDocumentTheme } from '@utils/theme';

// ConfirmModal sengaja statis, bukan lazy: dialog konfirmasi 54 baris ini
// tidak layak jadi chunk sendiri, dan selama ia lazy jalur `showConfirm` ->
// Suspense -> ModalBase punya satu titik gagal yang tidak terlihat dari state
// (E2E stack: klik eject sukses tapi tidak ada dialog yang ter-mount).
import ConfirmModal from '@components/ConfirmModal';

const UserInfoModal = lazy(() => import('@components/UserInfoModal'));
const PasswordPromptModal = lazy(() => import('@components/PasswordPromptModal'));
const ChatInfoModal = lazy(() => import('@components/ChatInfoModal'));
const DynamicIsland = lazy(() => import('@components/DynamicIsland'));
const CommandPalette = lazy(() => import('@components/CommandPalette'));
const ContextMenu = lazy(() => import('@components/ContextMenu'));
const CallOverlay = lazy(() => import('@components/CallOverlay'));
const SystemInitModal = lazy(() => import('@components/SystemInitModal'));

// [MODAL-PRELOAD] Preload semua chunk modal saat idle agar Suspense tidak pernah
// suspend di jalur normal — chunk sudah di-cache jauh sebelum modal pertama dibuka.
//
// [PERF 2026-12-07] Dulu pemanggilannya di top-level modul, sehingga halaman
// LOGIN ikut mengunduh 8 chunk modal chat (CallOverlay → webrtc,
// feature-editor, …) selagi LCP belum selesai. Sekarang dijadwalkan dari
// AppContent hanya bila sudah ada sesi, dan setelah event `load`.
const MODAL_PRELOADERS = [
  () => import('@components/UserInfoModal'),
  () => import('@components/PasswordPromptModal'),
  () => import('@components/ChatInfoModal'),
  () => import('@components/DynamicIsland'),
  () => import('@components/CommandPalette'),
  () => import('@components/ContextMenu'),
  () => import('@components/CallOverlay'),
  () => import('@components/SystemInitModal'),
];

/**
 * [MODAL-SUSPENSE] Boundary per-modal dengan fallback={null}.
 * KERUSAKAN YANG DIHINDARI: sebelumnya SEMUA modal + seluruh routes berada di
 * SATU Suspense dengan fallback LoadingScreen full-screen — membuka modal yang
 * chunk-nya belum ada menggantikan SELURUH aplikasi dengan spinner (blink
 * "seperti refresh DOM", terutama saat klik kanan pertama → ContextMenu).
 * Kini setiap modal punya boundary sendiri; jika suspend, HANYA modal itu yang
 * belum tampil — aplikasi di sekelilingnya tidak pernah terganggu. Ditambah
 * preload on-idle di atas, suspend praktis tak pernah terjadi.
 */
const ModalSuspense = ({ children }: { children: React.ReactNode }) => (
  <Suspense fallback={null}>{children}</Suspense>
);

// Stores & Hooks
import { useAuthStore } from './store/auth';
import { useThemeStore } from './store/theme';
import { useCommandPaletteStore } from './store/commandPalette';
import { useModalStore } from './store/modal';
import { useContextMenuStore } from './store/contextMenu';
import { preloadOnIdle } from '@utils/modalPreload';
import i18n from './i18n';
import { useCallStore } from './store/callStore';
import { useConversationStore } from './store/conversation';
import { useVerificationStore } from './store/verification';
import { onKtVerdictChange } from './lib/peerIdentityTrust';
import { useSystemStore } from './store/systemStore';
import { useGlobalShortcut } from './hooks/useGlobalShortcut';
import { useShallow } from 'zustand/react/shallow';

// Libs & Utils
import { transportClient, connectSocket, disconnectSocket } from './lib/transportClient';
import { initSocketListeners } from './lib/socketListeners';

// [LINT 2026-10-11] Baris `transportClient;` dihapus: pernyataan kosong tanpa
// efek (modul sudah di-import di atas, singleton dibuat saat import).
initSocketListeners();

// Verdict KT bisa berubah saat pesan berjalan (bukan hanya saat sync daftar
// percakapan). Muat ulang status banner dari roster yang sudah ada.
onKtVerdictChange(() => {
  const conversations = useConversationStore.getState().conversations;
  if (conversations.length > 0) {
    void useVerificationStore.getState().loadInitialStatus(conversations);
  }
});

// --- Components ---

const LoadingScreen = () => (
  <div className="w-full h-dvh flex items-center justify-center bg-bg-main">
    <Spinner size="lg" />
  </div>
);

// [docs/43 T3] Tujuan notifikasi datang sebagai token opaque di hash
// (`/chat#push=…`). Tukar dulu ke id percakapan lewat server — hash tidak ikut
// terkirim sebagai query, jadi token tidak masuk access log. Tanpa token,
// resolver ini hanya melewatkan children (perilaku lama).
const PushLinkResolver = ({ children }: { children: React.ReactNode }) => {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const pushToken = new URLSearchParams(hash.replace(/^#/, '')).get('push');
  // Token yang GAGAL ditukar; token baru tetap menahan render sampai selesai.
  const [failedToken, setFailedToken] = useState<string | null>(null);

  useEffect(() => {
    if (!pushToken) return;
    let cancelled = false;
    api<{ conversationId: string }>('/api/push/link', {
      method: 'POST',
      body: JSON.stringify({ token: pushToken }),
    })
      .then(({ conversationId }) => {
        if (!cancelled && conversationId) navigate(`/chat/${conversationId}`, { replace: true });
      })
      .catch(() => {
        if (!cancelled) setFailedToken(pushToken);
      });
    return () => { cancelled = true; };
  }, [pushToken, navigate]);

  if (pushToken && failedToken !== pushToken) return <LoadingScreen />;
  return <>{children}</>;
};

const Home = () => {
  const { conversations, loading } = useConversationStore(useShallow(state => ({
    conversations: state.conversations,
    loading: state.loading,
  })));

  if (loading) {
    return <LoadingScreen />;
  }

  // Jika user punya percakapan, redirect ke yang paling terakhir/pertama
  if (conversations.length > 0 && conversations[0]) {
    return <Navigate to={`/chat/${conversations[0].id}`} replace />;
  }

  // Jika tidak ada percakapan, tampilkan halaman Chat kosong (Welcome state)
  return <Chat />;
};

const PageWrapper = ({ children, noScroll = false }: { children: React.ReactNode, noScroll?: boolean }) => (
  <motion.div
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    exit={{ opacity: 0 }}
    transition={{ duration: 0.3 }}
    className={noScroll ? "h-full w-full overflow-hidden" : "h-full w-full overflow-y-auto"}
  >
    {children}
  </motion.div>
);

const AppContent = () => {
  const { theme, accent } = useThemeStore(useShallow(s => ({ theme: s.theme, accent: s.accent })));
  const { bootstrap, logout, user, isBootstrapping, hasRestoredKeys } = useAuthStore(useShallow(s => ({ 
    bootstrap: s.bootstrap, 
    logout: s.logout, 
    user: s.user, 
    isBootstrapping: s.isBootstrapping,
    hasRestoredKeys: s.hasRestoredKeys
  })));
  const openCommandPalette = useCommandPaletteStore(s => s.open);
  const { addCommands, removeCommands } = useCommandPaletteStore(useShallow(s => ({
    addCommands: s.addCommands,
    removeCommands: s.removeCommands,
  })));
  const navigate = useNavigate();
  const location = useLocation();
  const previousPathRef = useRef(location.pathname);

  // Judul tab mengikuti rute aktif, dan ikut berubah saat bahasa diganti.
  useEffect(() => {
    const applyTitle = () => {
      const path = location.pathname;
      if (path.startsWith('/login') || path.startsWith('/register')) return; // SEO pages own their title
      const routes: Array<[string, string]> = [
        ['/settings', 'settings'],
        ['/profile', 'profile'],
        ['/connect', 'connect'],
        ['/link', 'link'],
        ['/restore', 'restore'],
        ['/burner', 'burner'],
        ['/privacy', 'privacy'],
        ['/chat', 'chat'],
      ];
      const match = routes.find(([prefix]) => path.startsWith(prefix));
      document.title = match
        ? `${i18n.t(`common:page_titles.${match[1]}`)} · NYX`
        : 'NYX';
    };
    applyTitle();
    i18n.on('languageChanged', applyTitle);
    return () => i18n.off('languageChanged', applyTitle);
  }, [location.pathname]);

  // Focus management antar-route: pindahkan fokus ke konten utama setelah
  // navigasi SPA, bukan membiarkan fokus tertinggal di link sidebar.
  useEffect(() => {
    const previousPath = previousPathRef.current;
    previousPathRef.current = location.pathname;
    if (previousPath === location.pathname) return;
    if (location.pathname.startsWith('/login') || location.pathname.startsWith('/register')) return;

    const frame = requestAnimationFrame(() => {
      const target =
        document.getElementById('main-content') ??
        document.querySelector<HTMLElement>('main h1, main [data-page-heading], h1');
      if (!target) return;
      target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [location.pathname]);

  // --- Kondisi render modal global (on-demand chunk loading) ---
  const { isConfirmOpen, isProfileModalOpen, isPasswordPromptOpen, isChatInfoModalOpen } = useModalStore(useShallow(s => ({
    isConfirmOpen: s.isConfirmOpen,
    isProfileModalOpen: s.isProfileModalOpen,
    isPasswordPromptOpen: s.isPasswordPromptOpen,
    isChatInfoModalOpen: s.isChatInfoModalOpen
  })));
  const isContextMenuOpen = useContextMenuStore(s => s.isOpen);
  const isCallActive = useCallStore(s => s.callState !== 'idle');

  // --- System Status (Banner & Maintenance) ---
  const { maintenance, serverUnreachable, checkStatus } = useSystemStore(useShallow(s => ({
    maintenance: s.maintenance,
    serverUnreachable: s.serverUnreachable,
    checkStatus: s.checkStatus
  })));

  useEffect(() => {
    checkStatus();
    // Polling setiap 60 detik
    const interval = setInterval(checkStatus, 60000);
    // `checkStatus` sengaja tidak menandai server mati selama perangkat offline
    // (lihat systemStore), jadi periksa ulang segera saat jaringan kembali —
    // tanpa ini pemulihan bisa tertunda sampai polling berikutnya.
    const handleOnline = () => void checkStatus();
    window.addEventListener('online', handleOnline);
    return () => {
      clearInterval(interval);
      window.removeEventListener('online', handleOnline);
    };
  }, [checkStatus]);

  // --- [T4] Cover traffic scheduler (doc 26.10) ---
  // Client-local: server TIDAK boleh tahu percakapan mana yang menjalankan
  // cover — toggle disimpan lokal (settings store), timer disinkronkan dengan
  // daftar grup "Maximum" milik klien ini saja.
  useEffect(() => {
    if (!user) return;
    let mounted = true;
    Promise.all([
      import('@lib/coverTraffic'),
      import('@store/message'),
      import('@store/connection'),
      import('@store/settings'),
    ]).then(async ([cover, msgStore, connStore, settingsMod]) => {
      if (!mounted) return;
      const scheduler = cover.getCoverScheduler((conversationId) => {
        msgStore.useMessageStore.getState().sendCoverTraffic(conversationId);
      });
      scheduler.updatePreferences({
        isTransportConnected: () => connStore.useConnectionStore.getState().status === 'connected',
      });
      const { coverTrafficMaximumGroups, coverTrafficMasterEnabled } = settingsMod.useSettingsStore.getState();
      scheduler.updatePreferences({ masterEnabled: coverTrafficMasterEnabled, maximumGroups: new Set(coverTrafficMaximumGroups) });
      // [26.10.5 Q5] Burner default Maximum: gabungkan grup Maximum eksplisit
      // dengan semua burner yang diketahui conversation store, dan ikuti
      // perubahannya live (burner baru/pulih otomatis ter-arm). Snapshot grup
      // Maximum di-refresh tiap callback agar perubahan toggle terbaca.
      const convMod = await import('@store/conversation');
      const armFromStore = () => {
        const { coverTrafficMaximumGroups: currentMax } = settingsMod.useSettingsStore.getState();
        scheduler.updatePreferences({ maximumGroups: new Set(currentMax) });
        const { conversations } = convMod.useConversationStore.getState();
        scheduler.sync(cover.collectCoverArmedIds(currentMax, conversations));
      };
      armFromStore();
      convMod.useConversationStore.subscribe(armFromStore);
    }).catch(e => console.warn('[T4] Cover scheduler init failed:', e));
    return () => { mounted = false; };
  }, [user]);

  // --- Service Worker SPA Routing ---
  useEffect(() => {
    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data as
        | { type?: unknown; url?: unknown; endpoint?: unknown; challenge?: unknown }
        | null;
      // [docs/44 G] A verification push must be answered from the always-mounted
      // shell: it can arrive after the user leaves Settings, and the Settings
      // hook is gone by then. A closed socket means no answer; the row then
      // stays unverified and cleanup removes it after 24 hours.
      if (data?.type === 'NYX_PUSH_CHALLENGE') {
        if (typeof data.endpoint !== 'string' || typeof data.challenge !== 'string') return;
        if (transportClient.connected) {
          transportClient.sendEvent('push:verify', {
            endpoint: data.endpoint,
            challenge: data.challenge,
          });
          // [docs/44 G] The server sets `verifiedAt` on the first accepted
          // challenge; this is the only signal the client gets. Without it
          // Settings would keep saying "waiting for verification" forever.
          markPushVerified();
        }
        return;
      }
      if (!data || data.type !== 'PWA_ROUTER_NAVIGATE') return;
      // The service worker may only order an internal navigation. A deep link
      // comes from a (untrusted) push payload, so reject other origins and any
      // scheme that is not a relative path.
      const url = data.url;
      if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return;
      navigate(url);
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, [navigate]);

  // --- Shortcuts & Commands ---
  
  const settingsAction = useCallback(() => navigate('/settings'), [navigate]);
  
  const logoutAction = useCallback(() => {
    logout();
    disconnectSocket();
  }, [logout]);

  useGlobalShortcut(['Control', 'k'], openCommandPalette);
  useGlobalShortcut(['Meta', 'k'], openCommandPalette);

  // --- Toast Limiter ---
  const { toasts } = useToasterStore();
  const MAX_TOASTS = 3;

  useEffect(() => {
    toasts
      .filter((t) => t.visible) // Only consider visible toasts
      .filter((_, i) => i >= MAX_TOASTS) // Get toasts beyond the limit
      .forEach((t) => { toast.dismiss(t.id); }); // Dismiss them
  }, [toasts]);

  // [docs/43 §43.10.2] Auto-prune pesan lama saat storage penuh. Pesan yang
  // dihapus hanya salinan lokal; pengguna tetap harus tahu agar tidak mengira
  // riwayatnya hilang begitu saja.
  useEffect(() => {
    const handleStoragePruned = (event: Event) => {
      const count = (event as CustomEvent<{ count?: number }>).detail?.count ?? 0;
      if (count <= 0) return;
      toast(i18n.t('common:storage_pruned', { count }), { icon: '🧹', duration: 6000 });
    };
    window.addEventListener('nyx:storage-pruned', handleStoragePruned);
    return () => window.removeEventListener('nyx:storage-pruned', handleStoragePruned);
  }, []);

  useEffect(() => {
    const commands = [
      {
        id: 'settings',
        name: 'Settings',
        action: settingsAction,
        icon: <FiSettings />,
        section: 'Navigation',
        keywords: 'preferences options configuration',
      },
      {
        id: 'logout',
        name: 'Logout',
        action: logoutAction,
        icon: <FiLogOut />,
        section: 'General',
        keywords: 'sign out exit leave',
      },
    ];
    addCommands(commands);
    return () => removeCommands(commands.map(c => c.id));
  }, [addCommands, removeCommands, settingsAction, logoutAction]);

  // --- Lifecycle & Effects ---

  // [LINK] `/link` = perangkat baru sebelum punya sesi. Rute ini tidak perlu
  // socket: alurnya REST (`/api/auth/link/*`) lalu login biasa di akhir.
  const isDeviceFlow = useCallback((pathname: string) => {
      return pathname.startsWith('/link');
  }, []);

  // 1. Bootstrap Auth
  useEffect(() => {
    const initAuth = async () => {
      // [BURNER GUEST] Halaman /drop TIDAK punya sesi akun: identitas guest
      // dibuat BurnerChat lewat `POST /api/auth/burner` sesaat setelah mount.
      // Bootstrap store di sini BALAPAN dengan itu — refresh guest memang gagal
      // (token ephemeral), lalu fallback `GET /api/users/me` 401 dan jalur catch
      // bootstrap MEMBERSIHKAN cookie `at` + `user` yang baru diterbitkan.
      // Akibatnya uplink burner turun, identitas guest berganti, dan balasan host
      // (`burner:reply` hanya di-relay ke anggota room) tidak pernah sampai.
      if (isDropRoute(window.location.pathname)) {
        useAuthStore.setState({ isBootstrapping: false });
        return;
      }
      try {
        await bootstrap();
        
        const { user, accessToken, silentRefresh, logout } = useAuthStore.getState();
        // [BURNER GUEST] Guest tidak bisa di-refresh (token ephemeral) — jangan
        // pernah panggil logout() untuk mereka: logout menghapus cookie sesi yang
        // masih sah dan mematikan uplink burner yang sedang berjalan.
        const isGuest = user?.role === 'GUEST' || user?.id?.startsWith('guest_');
        // If we think we are logged in, but we don't have an AT
        if (user && !accessToken && !isGuest) {
          const success = await silentRefresh();
          if (!success) {
              logout();
          }
        }
      } catch (e) {
        console.log("Bootstrap error (normal for guests):", e);
      }
    };
    initAuth();
  }, [bootstrap]);

  // 1b. Modal preload — hanya setelah ada sesi dan halaman selesai dimuat.
  useEffect(() => {
    if (!user) return;
    const run = () => preloadOnIdle(MODAL_PRELOADERS);
    if (document.readyState === 'complete') {
      run();
      return;
    }
    window.addEventListener('load', run, { once: true });
    return () => window.removeEventListener('load', run);
  }, [user]);

  // 2. Manage Socket Connection
  useEffect(() => {
    if (isDeviceFlow(location.pathname)) {
      return;
    }
    if (user && useAuthStore.getState().hasRestoredKeys) {
      // [BUG 2026-11-15] Jangan gerbang pada `accessToken` di memori. Pada
      // deployment berbasis cookie HttpOnly, `silentRefresh()` cukup memvalidasi
      // sesi lewat probe `GET /api/users/me` lalu mengembalikan `true` TANPA
      // menerbitkan token JS — sehingga sesudah reload token selalu kosong di
      // sini. Gerbang lama membuat `connectSocket()` tidak pernah dipanggil:
      // status tersangkut `connecting`, banner ESTABLISHING_UPLINK abadi, dan
      // composer mati (E2E `groupFaults` 2026-11-15; REST tetap 200 karena
      // cookie). Socket mengautentikasi lewat cookie (WSS `withCredentials`)
      // atau tiket `/api/auth/transport-ticket` (WebTransport), jadi token
      // kosong sah — `connectSocket()` sendiri yang meneruskannya.
      connectSocket();
      // Safely attach WebRTC listeners immediately to the socket instance
      import('./lib/webrtc').then(({ initWebRTCListeners }) => {
        initWebRTCListeners();
      });
    } else {
      // Don't disconnect if on Burner Chat drop route (guest needs it)
      // or if on a device flow route that requires the socket for migration
      if (!isDropRoute(location.pathname) && !isDeviceFlow(location.pathname)) {
         disconnectSocket();
      }
    }
  }, [user, location.pathname, isDeviceFlow]);

  // 2a-bis. [docs/43 §43.11.3] Tab lain menulis ke cermin SQLite yang sama.
  // Segarkan daftar percakapan (satu request) dan, bila event menyebut
  // percakapan yang sedang terbuka, muat ulang pesannya. Tanpa ini tab pasif
  // hanya berubah setelah reload. Id dibaca dari `window.location` supaya efek
  // ini tidak perlu berlangganan ulang setiap navigasi.
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void (async () => {
      const [{ onDbBroadcast }, { useMessageStore }] = await Promise.all([
        import('@lib/dbBroadcast'),
        import('./store/message'),
      ]);
      if (cancelled) return;
      stop = onDbBroadcast((event) => {
        void useConversationStore.getState().loadConversations();
        const path = window.location.pathname;
        if (!path.startsWith('/chat/')) return;
        const openId = path.slice('/chat/'.length).split('/')[0];
        if (!openId) return;
        if (event.conversationId !== null && event.conversationId !== openId) return;
        void useMessageStore.getState().loadMessagesForConversation(openId);
      });
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  // 2b. [docs/34 §34.5] Loop monitor Key Transparency.
  //
  // Kenapa di app shell dan bukan di store kripto: langkah monitor adalah
  // pekerjaan latar yang hanya masuk akal selama sesi terautentikasi dengan
  // vault terbuka (`hasRestoredKeys`) — dan modul WASM-nya 295 KiB, jadi impor
  // dinamis di sini menjaga bundel awal tetap tanpa KT.
  useEffect(() => {
    if (!user || !hasRestoredKeys) return;

    let cancelled = false;
    let stop: (() => void) | undefined;
    let stopGossipListener: (() => void) | undefined;

    // [docs/30 §30.5 tahap C] Jangkar gossip dimuat lebih dulu: jalur kirim
    // menyisipkan `ktG` ke payload ter-seal, dan setelah reload cache RAM kosong
    // sampai langkah monitor pertama (30 s). Memuat jangkar tersimpan di sini
    // membuat pesan pertama sesi tetap membawa gossip.
    void (async () => {
      try {
        const { loadStoredAnchor, onKtSplitView } = await import('@lib/ktGossip');
        await loadStoredAnchor();
        if (cancelled) return;
        stopGossipListener = onKtSplitView((record) => {
          // Split-view: dua klien melihat root BERBEDA untuk ukuran pohon yang
          // SAMA. Tidak ada penjelasan sah untuk itu (`docs/30` §30.5) — ini
          // peringatan, bukan blokir: keputusan blokir tetap milik pin identitas.
          console.warn('[KT] Split-view tree head terdeteksi:', record);
          toast(i18n.t('chat:banners.kt_split_view', {
            defaultValue:
              'Key Transparency: two clients saw different tree heads for the same tree size. This should never happen — verify your contacts.',
          }), { icon: '⚠️', duration: 10000 });
        });
      } catch (error) {
        console.warn('[KT] Jangkar gossip tidak bisa dimuat:', error);
      }
    })();

    void (async () => {
      try {
        const [{ startKtMonitorLoop }, { monitorKeyTransparency }] = await Promise.all([
          import('@lib/ktMonitoring'),
          import('@lib/ktBundleProof'),
        ]);
        if (cancelled) return;
        stop = startKtMonitorLoop({
          run: async () => {
            try {
              const outcome = await monitorKeyTransparency();
              reportKtAvailable();
              return outcome;
            } catch (error) {
              reportKtUnavailable(error);
              throw error;
            }
          },
          onChanged: (changes) => {
            // Kenaikan `keyVersion` di log = kandidat rotasi kunci; pesan yang
            // datang dari kunci lama akan tampil `keyVersion` lama + terdeteksi
            // oleh pin identitas (`docs/34` §34.6 poin 1).
            toast(i18n.t('chat:banners.kt_key_rotation', {
              count: changes.length,
              defaultValue: 'Key Transparency: a contact key rotation was published in the log.',
            }), { icon: '🔐', duration: 6000 });
          },
          onError: (error) => {
            console.warn('[KT] Langkah monitor gagal (loop tetap berjalan):', error);
          },
        });
      } catch (error) {
        console.warn('[KT] Loop monitor tidak bisa dimulai:', error);
      }
    })();

    return () => {
      cancelled = true;
      stop?.();
      stopGossipListener?.();
    };
  }, [user, hasRestoredKeys]);

  // 2c. [docs/37 §37.3.6] Rotasi era grup terjadwal (PCS kasar tanpa MLS).
  //
  // Hanya grup tempat kita admin yang benar-benar berputar (dicek di dalam),
  // dan rotasi memakan bandwidth (metadata + distribusi kunci), jadi jadwalnya
  // 15 menit dengan jeda awal 2 menit — bukan tiap tick mailbox.
  useEffect(() => {
    if (!user || !hasRestoredKeys) return;

    let cancelled = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        const { startGroupEpochLoop, resumePendingGroupRotations } = await import('@lib/groupEpochRotation');
        if (cancelled) return;
        // Rotasi yang terputus (reload saat metadata belum ditulis) diselesaikan
        // lebih dulu: selama metadata memakai token lama, mailbox pull ditolak
        // 403 dan grup tak bisa dipakai sampai tick 2 menit pertama.
        void resumePendingGroupRotations().catch((error) => {
          console.warn('[Epoch] Rotasi tertunda tidak bisa diselesaikan:', error);
        });
        stop = startGroupEpochLoop();
      } catch (error) {
        console.warn('[Epoch] Loop rotasi era grup tidak bisa dimulai:', error);
      }
    })();

    return () => {
      cancelled = true;
      stop?.();
    };
  }, [user, hasRestoredKeys]);

  // 2d. [docs/37 §37.3.2] Poll mailbox grup (distribusi kunci tanpa graf).
  //
  // Envelope kunci grup sekarang ditulis ke mailbox percakapan, bukan direlai
  // `group:fulfilled_key` (yang membocorkan requester→fulfiller + menyimpan
  // `targetDeviceKey`). Tanpa poll ini kunci baru tidak akan pernah sampai ke
  // anggota lain — jadi loop ini bagian dari jalur kirim, bukan pelengkap.
  useEffect(() => {
    if (!user || !hasRestoredKeys) return;

    let cancelled = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        const { startGroupMailboxLoop } = await import('@lib/groupMailbox');
        if (cancelled) return;
        stop = startGroupMailboxLoop();
      } catch (error) {
        console.warn('[Mailbox] Loop mailbox grup tidak bisa dimulai:', error);
      }
    })();

    return () => {
      cancelled = true;
      stop?.();
    };
  }, [user, hasRestoredKeys]);

  // 2e. [docs/40 §40.8] Satu percobaan ulang impor riwayat hasil link.
  //
  // Impor bisa gagal setelah arsip terunggah (jaringan putus, tab ditutup,
  // kuota browser). Arsipnya hidup sampai TTL 30 menit, impor bersifat merge
  // (idempoten per id), dan penandanya hanya ada bila kegagalan itu terjadi —
  // jadi percobaan di app start berikutnya aman dan tanpa biaya bila bersih.
  useEffect(() => {
    if (!user || !hasRestoredKeys) return;
    let cancelled = false;
    void (async () => {
      try {
        const { autoRetryLinkedHistory } = await import('@lib/linkHistoryRetry');
        if (cancelled) return;
        const outcome = await autoRetryLinkedHistory();
        if (cancelled || !outcome) return;
        if (outcome.status === 'imported' && outcome.records > 0) {
          toast.success(i18n.t('common:link_history_restored', { count: outcome.records }));
        }
      } catch (error) {
        console.warn('[Link] Percobaan otomatis impor riwayat gagal:', error);
      }
    })();
    return () => { cancelled = true; };
  }, [user, hasRestoredKeys]);

  useEffect(() => {
    applyDocumentTheme(theme, accent);
  }, [theme, accent]);

  // 4. Visibility Change Handler
  useEffect(() => {
    const handleVisibilityChange = async () => {
      if (isDeviceFlow(location.pathname)) {
        return;
      }

      const socket = transportClient;

      if (document.visibilityState === 'visible') {
        const { user, accessToken, silentRefresh } = useAuthStore.getState();
        
        if (user && !accessToken) {
          await silentRefresh();
        }

        // If the app was locked in the background, we need to prompt the user.
        // `hasRestoredKeys` will be false, so the UI will naturally prompt them
        // if they try to read messages or if we trigger the auth check here.

        if (!socket?.connected) {
          if (user && useAuthStore.getState().hasRestoredKeys) {
            connectSocket();
          }
        } else {
          // Kalo socket-nya ternyata ga diputus sama OS, kita tembak event active manual
          transportClient.sendEvent("user:active");
        }

        if (user) {
          useConversationStore.getState().resyncState().catch(err => {
            console.error("❌ Error during resync:", err);
          });
        }
      }
      else if (document.visibilityState === 'hidden') {
        if (socket?.connected) {
          // Kasih tau server kalau user lagi minimize app/pindah tab/kunci layar
          transportClient.sendEvent("user:away");
        }

        // --- AUTH LOCK (Cryptographic Wipe) ---
        // If the user has Privacy Cloak enabled, we also wipe the keys from RAM and sessionStorage.
        const { privacyCloak } = await import('./store/settings').then(m => m.useSettingsStore.getState());
        
        // Re-check visibility state after the async import to prevent race conditions
        if (privacyCloak && document.visibilityState === 'hidden') {
           useAuthStore.getState().lockApp();
        }
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleVisibilityChange);
    };
  }, [user, location.pathname, isDeviceFlow]);

  // --- CEGAT RENDER JIKA MODE MAINTENANCE AKTIF ---
  // Server tak terjangkau menang atas flag maintenance lama (flag itu bisa basi).
  if (maintenance && !serverUnreachable) {
    return <MaintenancePage onRetry={checkStatus} />;
  }

  return (
    <MotionConfig reducedMotion="user">
    <>
      {/* Gerbang versi klien lebih dulu: bila server sekaligus tak terjangkau,
          layar server-down (dirender sesudahnya, z sama) yang tampil di atas. */}
      <ClientVersionRequiredPage />
      {/* Overlay server-down: app tetap ter-mount di bawahnya (state tidak hilang). */}
      {serverUnreachable && <ServerDownPage onRetry={checkStatus} />}
      <Toaster
        position="top-center"
        reverseOrder={false}
        containerStyle={{ zIndex: 99999 }}
        toastOptions={{
          duration: 5000,
          className: 'glass-toast',
          style: {
            background: 'var(--bg-surface)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border)',
            boxShadow: 'var(--shadow-neu-flat)',
          },
          success: {
            duration: 3000,
            iconTheme: {
              primary: 'var(--color-accent, #3b82f6)',
              secondary: '#fff',
            },
          },
          error: {
            iconTheme: {
              primary: '#ef4444',
              secondary: '#fff',
            },
          },
        }}
      />

      <PrivacyCloak />

      {/* Global Modals & UI Elements — render on-demand agar chunk modal
          hanya diunduh saat benar-benar dibutuhkan */}
      <ErrorBoundary>
        {/* [MODAL-SUSPENSE] Setiap modal di boundary sendiri (fallback={null}):
            suspend modal tidak pernah mengganggu app di sekelilingnya — dulu
            SEMUA modal + routes berada di SATU boundary ber-fallback
            LoadingScreen full-screen, sehingga membuka modal yang chunk-nya
            belum ada menggantikan SELURUH aplikasi (blink "refresh DOM"). */}
        <ModalSuspense>
          {/* CommandPalette wajib selalu ter-mount: dia mendaftarkan command
              navigasi global di dalam dirinya */}
          <CommandPalette />
        </ModalSuspense>
        {isConfirmOpen && <ConfirmModal />}
        <ModalSuspense>{isProfileModalOpen && <UserInfoModal />}</ModalSuspense>
        <ModalSuspense>{isPasswordPromptOpen && <PasswordPromptModal />}</ModalSuspense>
        <ModalSuspense>{isChatInfoModalOpen && <ChatInfoModal />}</ModalSuspense>
        <ModalSuspense>
          <DynamicIsland />
        </ModalSuspense>
        <ModalSuspense>{isContextMenuOpen && <ContextMenu />}</ModalSuspense>
        <ModalSuspense>{isCallActive && <CallOverlay />}</ModalSuspense>
        <ModalSuspense>
          <SystemInitModal />
        </ModalSuspense>

        {/* [MODAL-SUSPENSE] Boundary untuk routes: hanya halaman lazy yang
            suspend di sini (fallback per-navigasi, bukan per-modal). */}
        <Suspense fallback={<LoadingScreen />}>
        <div className="w-full h-dvh max-w-[1920px] mx-auto relative shadow-2xl overflow-hidden bg-bg-main flex flex-col pt-safe">
          {/* Banner Status Sistem */}
          <SystemBanner />

          {/* Area Konten Aplikasi Utama */}
          <div className="flex-1 w-full overflow-hidden relative">
            <Routes>
              {/* Public/Auth Routes */}
              <Route path="/" element={
                isBootstrapping ? <LoadingScreen /> : 
                (user && hasRestoredKeys) ? <Navigate to="/chat" replace /> :
                <Navigate to="/login" replace />
                }
              />
              <Route path="/login" element={
                isBootstrapping ? <LoadingScreen /> : 
                (user && hasRestoredKeys) ? <Navigate to="/chat" replace /> :
                <PageWrapper><Login /></PageWrapper>
                }
              />
              <Route path="/register" element={
                isBootstrapping ? <LoadingScreen /> :
                <PageWrapper><Register /></PageWrapper>
                }
              />
              <Route path="/restore" element={<PageWrapper><Restore /></PageWrapper>} />
              {/* [LINK 2026-10-18] Publik: perangkat baru belum punya sesi. */}
              <Route path="/link" element={<PageWrapper><LinkDevicePage /></PageWrapper>} />
              {/* [docs/35 residual] Benchmark perangkat: publik supaya HP bisa
                  membuka tanpa sesi; nonaktif pada build default. */}
              <Route path="/bench/pq" element={<PageWrapper><PqDeviceBenchPage /></PageWrapper>} />
              <Route path="/drop" element={<PageWrapper noScroll={true}><BurnerChat /></PageWrapper>} />

              {/* Protected Routes */}
              <Route element={<ProtectedRoute />}>
                <Route path="/chat" element={<PageWrapper noScroll={true}><PushLinkResolver><Home /></PushLinkResolver></PageWrapper>} />
                <Route path="/chat/:conversationId" element={<PageWrapper noScroll={true}><Chat /></PageWrapper>} />

                <Route path="/settings" element={<PageWrapper><SettingsPage /></PageWrapper>} />
                <Route path="/settings/keys" element={<PageWrapper><KeyManagementPage /></PageWrapper>} />
                <Route path="/settings/sessions" element={<PageWrapper><SessionManagerPage /></PageWrapper>} />
                <Route path="/settings/privacy" element={<PageWrapper><PrivacyStatusPage /></PageWrapper>} />
                <Route path="/admin-console" element={<PageWrapper><AdminDashboard /></PageWrapper>} />

                <Route path="/profile/:userId" element={<PageWrapper><ProfilePage /></PageWrapper>} />
                <Route path="/connect" element={<PageWrapper><ConnectPage /></PageWrapper>} />
                {/* [docs/30 WS-I] link pendek /u/<hashId> → alur connect */}
                <Route path="/u/:hashId" element={<PageWrapper><UsernameLinkPage /></PageWrapper>} />
              </Route>

              {/* Fallback */}
              <Route path="*" element={<PageWrapper><NotFoundPage /></PageWrapper>} />
            </Routes>
          </div>
        </div>
        </Suspense>
      </ErrorBoundary>
    </>
    </MotionConfig>
  );
};

export default function App() {
  return (
    <BrowserRouter>
      <AppContent />
    </BrowserRouter>
  );
}
