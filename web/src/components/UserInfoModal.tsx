import DefaultAvatar from '@/components/ui/DefaultAvatar';
import { useEffect, useState } from 'react';
import { useModalStore } from '@store/modal';
import { useNavigate } from 'react-router-dom';
import { toAbsoluteUrl } from '@utils/url';
import { authFetch } from '@lib/api';
import { apiErrorTranslator, formatApiError, formatApiErrorOr } from '@lib/apiErrorText';
import type { User } from '@store/auth';
import { Spinner } from './Spinner';
import toast from 'react-hot-toast';

import SafetyNumberModal from './SafetyNumberModal';
import { useConversationStore } from '@store/conversation';
import { useVerificationStore } from '@store/verification';
import { useAuthStore } from '@store/auth';
import { usePresenceStore } from '@store/presence';
// [docs/28 Tier 1.5 / D14] presence lazy (langganan per-kontak).
import { usePresenceSubscription } from '@hooks/usePresenceSubscription';
import { useShallow } from 'zustand/react/shallow';
import { captureAndLog } from '@utils/feedback';
import ModalBase from './ui/ModalBase';
import MediaGallery from './MediaGallery';
import { AnimatedTabs } from './ui/AnimatedTabs';
import { useUserProfile } from '@hooks/useUserProfile';
import { asConversationId, ProfileUser } from '@nyx/shared';
import { useTranslation } from 'react-i18next';

export default function UserInfoModal() {
  const { t } = useTranslation(['modals', 'common', 'chat']);
  const { isProfileModalOpen, profileUserId, closeProfileModal } = useModalStore(useShallow(s => ({
    isProfileModalOpen: s.isProfileModalOpen, profileUserId: s.profileUserId, closeProfileModal: s.closeProfileModal
  })));
  const { activeId, conversations } = useConversationStore(useShallow(s => ({ 
    activeId: s.activeId, 
    conversations: s.conversations
  })));
  
  const activeConversation = conversations.find(c => c.id === activeId);
  const isPqDr = activeConversation?.encryptionMode === 'SPQR';

  const { verifiedStatus, setVerified } = useVerificationStore(useShallow(s => ({ verifiedStatus: s.verifiedStatus, setVerified: s.setVerified })));
  const onlineUsers = usePresenceStore(s => s.onlineUsers);
  const navigate = useNavigate();
  const [user, setUser] = useState<ProfileUser | null>(null);
  // [docs/28 Tier 1.5 / D14] presence lazy: modal profil meminta status user ini.
  usePresenceSubscription(user ? [String(user.id)] : []);
  const profile = useUserProfile(user);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showSafetyModal, setShowSafetyModal] = useState(false);
  const [safetyNumber, setSafetyNumber] = useState('');
  const [activeTab, setActiveTab] = useState('about');

  // Subscribe to blockedUserIds changes to ensure UI updates when blocking/unblocking
  const blockedUserIds = useAuthStore(state => state.blockedUserIds);

  const tabs = [
    { id: 'about', label: t('modals:user_info_modal.about', 'About') },
    { id: 'media', label: t('modals:user_info_modal.media', 'Media') },
  ];

  const isAlreadyVerified = activeId ? !!verifiedStatus[activeId] : false;

  useEffect(() => {
    if (!profileUserId) {
      setUser(null);
      return;
    }

    const fetchUser = async () => {
      setLoading(true);
      setError(null);
      setUser(null);
      try {
        const userData = await authFetch<ProfileUser>(`/api/users/${profileUserId}`);
        setUser(userData);
      } catch (e) {
        setError(formatApiError(e, apiErrorTranslator(t)));
      } finally {
        setLoading(false);
      }
    };

    fetchUser();
  }, [profileUserId]);

  const handleViewProfile = () => {
    if (!user) return;
    closeProfileModal();
    navigate(`/profile/${user.id}`);
  };

  const handleVerifySecurity = async () => {
    if (!user?.publicKey) {
      setError(t('modals:user_info.errors.no_keys'));
      return;
    }

    try {
      const { generateSafetyNumber } = await import('@lib/crypto-worker-proxy');
      const { computeSafetyNumberParts } = await import('@utils/safetyNumber');
      const { getEncryptionKeyPair, getPqEncryptionKeyPair, getSigningPrivateKey } = useAuthStore.getState();

      const keyPair = await getEncryptionKeyPair();
      if (!keyPair || !keyPair.publicKey) {
        throw new Error(t('modals:user_info.errors.my_key_missing'));
      }
      
      const pqKeyPair = await getPqEncryptionKeyPair().catch(() => null);
      const mySigningKey = await getSigningPrivateKey();

      // FIXED: Removed 'any' and explicitly cast to ProfileUser
      const { myPublicKeyCombined, theirPublicKeyCombined } = await computeSafetyNumberParts(
        keyPair.publicKey,
        pqKeyPair?.publicKey || null,
        mySigningKey,
        user as ProfileUser & { publicKey: string }
      );

      const sn = await generateSafetyNumber(myPublicKeyCombined, theirPublicKeyCombined);
      setSafetyNumber(sn);
      setShowSafetyModal(true);

    } catch (e: unknown) {
      console.error("Safety Number generation error:", e);
      setError((e instanceof Error ? e.message : t('common:errors.unknown')) || t('modals:user_info.errors.safety_number_failed'));
    }
  };

  const handleReportUser = async () => {
    if (!user) return;
    const reason = prompt(t('modals:user_info_modal.prompt_report', 'Enter reason for reporting this user:'));
    if (!reason) return;
    
    try {
      await authFetch('/api/reports/user', {
        method: 'POST',
        body: JSON.stringify({ reportedUserId: user.id, reason })
      });
      toast.success(t('modals:report.success'));
    } catch (e: unknown) {
      // [2026-10-27] 4xx dari server = kode mesin (`RATE_LIMITED`); pakai
      // kalimat konteks bila server tidak memberi detail yang bisa dibaca.
      toast.error(formatApiErrorOr(e, apiErrorTranslator(t), t('modals:report.failed')));
    }
  };

  const renderContent = () => {
    if (loading) return <div className="flex justify-center items-center min-h-[200px]"><Spinner /></div>;
    if (error) return <p className="text-center text-red-500 font-mono text-sm">{error}</p>;
    if (user) {
      const isOnline = onlineUsers.has(user.id);
      return (
        <div className="flex flex-col gap-6">
          <div className="flex items-start gap-6">
            {/* Avatar: INSET (Pressed in) - Looks like a porthole */}
            <div className="relative w-24 h-24 rounded-full shadow-neu-pressed dark:shadow-neu-pressed-dark flex items-center justify-center p-1 bg-bg-main">
               {profile.avatarUrl ? (
                 <img width="96" height="96" loading="lazy" decoding="async"
                   src={toAbsoluteUrl(profile.avatarUrl)}
                   alt={profile.name}
                   className="w-full h-full rounded-full object-cover"
                 />
               ) : (
                 <DefaultAvatar
                   name={profile.name}
                   id={user?.id}
                   className="w-full h-full"
                 />
               )}
               <div className={`absolute bottom-1 right-1 w-4 h-4 border-2 border-bg-main rounded-full shadow-neu-flat dark:shadow-neu-flat-dark ${isOnline ? 'bg-green-500' : 'bg-gray-400'}`} />
            </div>

            {/* Info: Left Aligned */}
            <div className="flex-1 pt-2">
              <h3 className="text-2xl font-bold tracking-tight text-text-primary">{profile.name}</h3>
              {/* ID Badge: Extruded pill */}
              <div className="flex flex-col items-start gap-2 mt-2">
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full shadow-neu-flat dark:shadow-neu-flat-dark bg-bg-main">
                   <span className="text-xs font-mono text-text-secondary uppercase">{t('modals:user_info.id_label')}</span>
                   <span className="text-sm font-mono text-accent">#{user.id.substring(0, 8)}</span>
                </div>
                {user.isVerified && (
                  <span className="text-[11px] text-emerald-500 font-bold tracking-widest uppercase px-2">
                    {t('modals:user_info.verified')}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="w-full text-left">
             <label className="text-[11px] font-bold uppercase tracking-widest text-text-secondary pl-2 mb-1 block">{t('common:profile.bio_data')}</label>
             <div className="
               w-full p-4 rounded-xl min-h-[80px]
               bg-bg-main text-text-primary text-sm font-medium
               shadow-neu-pressed dark:shadow-neu-pressed-dark
               border border-text-secondary/10
             ">
               {profile.description || <span className="opacity-40 italic">{t('modals:user_info_modal.no_data')}</span>}
             </div>
          </div>
          
          <div className="w-full">
            <div className="flex items-center justify-between p-4 rounded-xl bg-bg-main shadow-neu-pressed dark:shadow-neu-pressed-dark border border-text-secondary/10">
              <div className="flex flex-col gap-0.5">
                <span className="font-bold text-sm uppercase tracking-wider text-text-primary">{t('modals:user_info.pq_status')}</span>
                <span className="text-[11px] text-text-secondary opacity-60">{t('modals:user_info.pq_desc')}</span>
              </div>
              <div className="p-2 rounded-full bg-green-500/20 text-green-500">
                <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
              </div>
            </div>
          </div>
        </div>
      );
    }
    return null;
  };

  return (
    <>
      <ModalBase
        isOpen={isProfileModalOpen}
        onClose={closeProfileModal}
        title={profile.name || t('common:defaults.user')}
      >
        <div className="flex flex-col gap-4">
          <div className="px-4 md:px-0">
            <AnimatedTabs tabs={tabs} activeTab={activeTab} onTabChange={setActiveTab} />
          </div>

          {activeTab === 'about' && (
            <>
              {renderContent()}
              {user && (
                <div className="w-full grid grid-cols-1 gap-3 pt-6 border-t border-text-secondary/10">
                  <button
                    onClick={handleViewProfile}
                    className="
                      w-full py-3 rounded-xl font-bold uppercase tracking-wider text-xs
                      bg-bg-main text-text-primary
                      shadow-neu-flat dark:shadow-neu-flat-dark 
                      active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark
                      hover:text-accent transition-all
                    "
                  >
                    {t('modals:user_info_modal.view_personnel')}
                  </button>
                  <button
                    onClick={handleVerifySecurity}
                    className="
                      w-full py-3 rounded-xl font-bold uppercase tracking-wider text-xs
                      bg-bg-main text-text-primary
                      shadow-neu-flat dark:shadow-neu-flat-dark 
                      active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark
                      hover:text-green-500 transition-all
                    "
                  >
                    {t('modals:user_info_modal.verify_handshake')}
                  </button>
                  {user && user.id !== useAuthStore.getState().user?.id && (
                    <>
                      {blockedUserIds.includes(user.id) ? (
                        <button
                          onClick={() => {
                            useAuthStore.getState().unblockUser(user.id).catch(captureAndLog);
                          }}
                          className="
                            w-full py-3 rounded-xl font-bold uppercase tracking-wider text-xs
                            bg-bg-main text-red-500
                            shadow-neu-flat dark:shadow-neu-flat-dark 
                            active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark
                            hover:bg-red-500 hover:text-white transition-all
                          "
                        >
                          {t('modals:user_info_modal.unblock_signal')}
                        </button>
                      ) : (
                        <button
                          onClick={() => {
                            useAuthStore.getState().blockUser(user.id).catch(captureAndLog);
                          }}
                          className="
                            w-full py-3 rounded-xl font-bold uppercase tracking-wider text-xs
                            bg-bg-main text-text-secondary
                            shadow-neu-flat dark:shadow-neu-flat-dark 
                            active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark
                            hover:text-red-500 transition-all
                          "
                        >
                          {t('modals:user_info_modal.block_signal')}
                        </button>
                      )}
                      
                      <button
                        onClick={handleReportUser}
                        className="
                          w-full py-3 rounded-xl font-bold uppercase tracking-wider text-xs
                          bg-bg-main text-text-secondary
                          shadow-neu-flat dark:shadow-neu-flat-dark 
                          active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark
                          hover:text-yellow-500 transition-all
                        "
                      >
                        {t('modals:user_info_modal.report_signal')}
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}

          {activeTab === 'media' && activeId && (
            <div className="min-h-[300px]">
              <MediaGallery conversationId={asConversationId(activeId)} />
            </div>
          )}
        </div>
      </ModalBase>
      
      {showSafetyModal && user && (
        <SafetyNumberModal
          safetyNumber={safetyNumber}
          userName={profile.name}
          onClose={() => setShowSafetyModal(false)}
          onVerify={() => {
            if (activeId && user.publicKey) {
              // [docs/29 §7.2] verifikasi = menerima kunci baru (hard gate kirim).
              setVerified(activeId, safetyNumber, String(user.id));
            }
            setShowSafetyModal(false);
          }}
          isVerified={isAlreadyVerified}
          hasPeerPQ={!!user.pqPublicKey}
          hasPeerSigning={!!user.signingKey}
        />
      )}
    </>
  );
}
