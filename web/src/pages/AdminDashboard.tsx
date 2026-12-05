import { useEffect, useState } from 'react';
import { authFetch } from '@lib/api';
import toast from 'react-hot-toast';
import BanUserModal from '@components/BanUserModal';
import { useModalStore } from '@store/modal';
import { useShallow } from 'zustand/react/shallow';
import { FiRefreshCw, FiUnlock, FiAlertTriangle } from 'react-icons/fi';
import { useAuthStore } from '@store/auth';
import { useNavigate } from 'react-router-dom';
import i18n from '../i18n';

import { useTranslation } from 'react-i18next';
// [2026-10-27] 403/404 admin berbentuk kode mesin — petakan sebelum ditampilkan.
import { apiErrorTranslator, formatApiErrorOr } from '@lib/apiErrorText';

interface BannedUser {
  id: string;
  username: string;
  email: string;
  bannedAt: string;
  // [docs/43 §43.16.4 R3] Kode enum dari server, bukan kalimat operator.
  banReason: string;
}

// [AUDIT laporan] Detail dibuka server-side (ter-seal) hanya untuk role admin;
// Discord tidak pernah menerima identitas pelapor/terlapor.
interface AdminReport {
  id: string;
  kind: 'USER' | 'BUG';
  createdAt: string;
  reporterId: string | null;
  reportedUserId: string | null;
  title: string | null;
  details: string | null;
}

export default function AdminDashboard() {
  const { t } = useTranslation('admin');
  const { user } = useAuthStore(useShallow(s => ({ user: s.user })));
  const navigate = useNavigate();
  const [metrics, setMetrics] = useState<{
    vps: { ramUsage: string; uptime: string };
    db: { totalUsers: string; totalMessages: string };
    storage: { totalSizeMB: string; totalFiles: string };
  } | null>(null);
  const [bannedUsers, setBannedUsers] = useState<BannedUser[]>([]);
  const [reports, setReports] = useState<AdminReport[]>([]);
  const [isBanModalOpen, setIsBanModalOpen] = useState(false);
  const { showConfirm } = useModalStore(useShallow(s => ({ showConfirm: s.showConfirm })));

  // --- Data Loading Functions ---
  const loadMetrics = () => {
    authFetch('/api/admin/system-status')
      .then((res: unknown) => setMetrics(res as { vps: { ramUsage: string; uptime: string; }; db: { totalUsers: string; totalMessages: string; }; storage: { totalSizeMB: string; totalFiles: string; }; }))
      // 403 admin / 429 dijelaskan apa adanya; tanpa detail server, kalimat
      // konteks "gagal memuat metrik" tetap dipakai (bukan "Something went wrong").
      .catch((err: unknown) =>
        toast.error(formatApiErrorOr(err, apiErrorTranslator(t), t('errors:failed_to_load_metrics', 'Failed to load metrics')))
      );
  };

  const loadBannedUsers = () => {
    authFetch<BannedUser[]>('/api/admin/banned-users')
      .then((res) => setBannedUsers(res))
      .catch((err) => console.error("Failed to load banned users", err));
  };

  const loadReports = () => {
    authFetch<{ reports: AdminReport[] }>('/api/admin/reports')
      .then((res) => setReports(res.reports))
      .catch((err) => console.error("Failed to load reports", err));
  };

  const loadAllData = () => {
    loadMetrics();
    loadBannedUsers();
    loadReports();
  };

  useEffect(() => {
    if (user?.role !== 'ADMIN') {
      toast.error(i18n.t('errors:access_denied', 'Access Denied'));
      navigate('/');
    } else {
      loadAllData();
    }
  }, [user, navigate]);

  const handleUnban = (bannedUser: BannedUser) => {
    showConfirm(
      "Unban User",
      `Are you sure you want to lift the ban for @${bannedUser.username}?`,
      async () => {
        try {
          await authFetch('/api/admin/unban', {
            method: 'POST',
            body: JSON.stringify({ userId: bannedUser.id })
          });
          toast.success(i18n.t('common:user_unbanned', `User @${bannedUser.username} unbanned!`, { username: bannedUser.username }));
          loadAllData();
        } catch (e: unknown) {
          toast.error(formatApiErrorOr(e, apiErrorTranslator(t), t('unban_failed', 'Failed to unban user.')));
        }
      }
    );
  };

  if (user?.role !== 'ADMIN') return null;

  if (!metrics) return (
    <div className="flex items-center justify-center h-dvh bg-bg-main text-text-secondary font-mono animate-pulse">
      INITIALIZING SYSTEM LINK...
    </div>
  );

  return (
    <div className="min-h-dvh bg-bg-main text-text-primary p-8 font-mono overflow-y-auto">
      <div className="flex items-center justify-between mb-6 border-b border-text-secondary/10 pb-4">
        <h1 className="text-2xl text-accent tracking-widest font-bold">
          NYX MISSION CONTROL
        </h1>
        <button
          type="button"
          onClick={loadAllData}
          aria-label={t('refresh_data')}
          className="p-2 hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 rounded-full text-text-secondary transition-colors"
        >
          <FiRefreshCw size={20} />
        </button>
      </div>

      <>
          {/* Grid Statistik */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
            <div className="bg-bg-surface p-6 rounded-xl border border-text-secondary/10 shadow-lg">
              <h3 className="text-xs font-bold opacity-50 mb-2 tracking-wider">{t('vps_ram')}</h3>
              <p className="text-xl font-bold">{metrics?.vps.ramUsage}</p>
              <p className="text-xs text-text-secondary mt-2">{t('uptime')} {metrics?.vps.uptime}</p>
            </div>
            <div className="bg-bg-surface p-6 rounded-xl border border-text-secondary/10 shadow-lg">
              <h3 className="text-xs font-bold opacity-50 mb-2 tracking-wider">{t('active_db')}</h3>
              <div className="flex justify-between items-end">
                 <div>
                    <p className="text-2xl font-bold">{metrics?.db.totalUsers}</p>
                    <p className="text-xs text-text-secondary">{t('users')}</p>
                 </div>
                 <div className="text-right">
                    <p className="text-xl font-bold text-accent">{metrics?.db.totalMessages}</p>
                    <p className="text-xs text-text-secondary">{t('messages')}</p>
                 </div>
              </div>
            </div>
            <div className="bg-bg-surface p-6 rounded-xl border border-text-secondary/10 shadow-lg">
              <h3 className="text-xs font-bold opacity-50 mb-2 tracking-wider">{t('storage')}</h3>
              <p className="text-2xl font-bold text-blue-400">{metrics?.storage.totalSizeMB}</p>
              <p className="text-xs text-text-secondary mt-2">{metrics?.storage.totalFiles} {t('files')}</p>
            </div>
          </div>

          {/* Enforcement Panel */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            {/* Ban Action */}
            <div className="lg:col-span-1">
              <div className="bg-bg-surface p-8 rounded-xl border border-red-500/20 shadow-lg">
                <h2 className="text-lg text-red-500 mb-6 font-bold flex items-center gap-2">
                  <FiAlertTriangle /> ENFORCEMENT
                </h2>
                <p className="text-sm text-text-secondary mb-6 leading-relaxed">
                  Suspend user access immediately. This action will forcibly disconnect the user and prevent future logins.
                </p>
                <button 
                    onClick={() => setIsBanModalOpen(true)} 
                    className="w-full bg-red-500 px-6 py-3 rounded-lg text-white font-bold hover:bg-red-600 transition-all shadow-lg shadow-red-500/20"
                >
                    OPEN BAN TERMINAL
                </button>
              </div>
            </div>

            {/* Banned Users List */}
            <div className="lg:col-span-2">
              <div className="bg-bg-surface rounded-xl border border-text-secondary/10 shadow-lg overflow-hidden flex flex-col h-[500px]">
                <div className="p-4 border-b border-text-secondary/10 bg-black/5 dark:bg-white/5 flex justify-between items-center">
                  <h3 className="font-bold text-sm tracking-wider">{t('suspended_accounts', 'SUSPENDED ACCOUNTS')} ({bannedUsers.length})</h3>
                </div>
                
                <div className="flex-1 overflow-y-auto p-4 space-y-3">
                  {bannedUsers.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full text-text-secondary">
                      <FiUnlock size={32} className="mb-2" />
                      <p>{t('no_active_suspensions', 'No active suspensions')}</p>
                    </div>
                  ) : (
                    bannedUsers.map(bannedUser => (
                      <div key={bannedUser.id} className="bg-bg-main p-4 rounded-lg border border-text-secondary/10 flex flex-col md:flex-row md:items-center justify-between gap-4">
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-bold text-red-400">@{bannedUser.username}</span>
                            <span className="text-xs text-text-secondary bg-black/5 dark:bg-white/5 px-2 py-0.5 rounded">{bannedUser.email}</span>
                          </div>
                          <div className="text-xs text-text-secondary font-mono mb-1">ID: {bannedUser.id}</div>
                          <div className="text-xs text-text-secondary">
                            <span className="opacity-60">{t('reason', 'Reason:')}</span> <span className="font-mono text-text-secondary">{bannedUser.banReason}</span>
                          </div>
                          <div className="text-[11px] text-text-secondary mt-1">
                            {t('banned', 'Banned:')} {new Date(bannedUser.bannedAt).toLocaleString()}
                          </div>
                        </div>
                        
                        <button 
                          onClick={() => handleUnban(bannedUser)}
                          className="
                            flex items-center gap-2 px-4 py-2 rounded-lg 
                            bg-green-500/10 text-green-500 border border-green-500/20
                            hover:bg-green-500 hover:text-white transition-all text-xs font-bold uppercase
                            self-start md:self-center
                          "
                        >
                          <FiUnlock /> {t('unban', 'Unban')}
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Laporan abuse/bug — satu-satunya tempat identitas dibuka. */}
          <div className="mt-8 bg-bg-surface rounded-xl border border-text-secondary/10 shadow-lg overflow-hidden">
            <div className="p-4 border-b border-text-secondary/10 bg-black/5 dark:bg-white/5">
              <h3 className="font-bold text-sm tracking-wider">REPORTS ({reports.length})</h3>
            </div>
            <div className="max-h-[420px] overflow-y-auto divide-y divide-text-secondary/10">
              {reports.length === 0 ? (
                <p className="p-6 text-center text-text-secondary text-sm">No reports</p>
              ) : (
                reports.map(report => (
                  <article key={report.id} className="p-4 space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                      <span className={`px-2 py-0.5 rounded font-bold ${report.kind === 'USER' ? 'bg-red-500/10 text-red-400' : 'bg-yellow-500/10 text-yellow-500'}`}>
                        {report.kind}
                      </span>
                      <span>{new Date(report.createdAt).toLocaleString()}</span>
                      <span className="font-mono opacity-60">{report.id}</span>
                    </div>
                    {report.title && <p className="font-bold">{report.title}</p>}
                    <p className="text-sm whitespace-pre-wrap break-words">{report.details}</p>
                    <div className="text-xs text-text-secondary font-mono flex flex-wrap gap-x-4 gap-y-1">
                      <span>Reporter: {report.reporterId ?? '—'}</span>
                      {report.reportedUserId && <span>Reported: {report.reportedUserId}</span>}
                    </div>
                  </article>
                ))
              )}
            </div>
          </div>
      </>

      <BanUserModal 
        isOpen={isBanModalOpen} 
        onClose={() => setIsBanModalOpen(false)}
        onSuccess={loadAllData}
      />
    </div>
  );
}
