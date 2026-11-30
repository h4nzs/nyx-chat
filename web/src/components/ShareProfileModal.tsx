import { FiCopy, FiCheck } from 'react-icons/fi';
import ModalBase from './ui/ModalBase';
import QRCodeRaw from 'react-qr-code';
import { useAuthStore } from '@store/auth';
import { useUserProfile } from '@hooks/useUserProfile';
import { useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import DefaultAvatar from '@/components/ui/DefaultAvatar';
// [docs/30 §30.13 WS-I] Link pendek `/u/<hashId>` — tautan yang dibagikan HANYA
// memuat hashId (nilai yang sudah dipakai untuk pencocokan persis), bukan userId
// mentah + profil terenkripsi seperti bentuk lama `/connect?u=…&i=…&p=…`.
// Bentuk lama tetap DIBACA (QR yang sudah beredar tidak boleh mati) — lihat
// `parseProfileShareLink` di `@utils/usernameLink`.
import { buildUsernameLink, isValidShareId } from '@utils/usernameLink';

const QRCode = (
  (QRCodeRaw as { default?: { default?: typeof QRCodeRaw } }).default?.default ||
  (QRCodeRaw as { default?: typeof QRCodeRaw }).default ||
  QRCodeRaw
) as typeof QRCodeRaw;

interface Props {
  onClose: () => void;
}

export default function ShareProfileModal({ onClose }: Props) {
  const { t } = useTranslation(['modals', 'common']);
  const user = useAuthStore(state => state.user);
  const profile = useUserProfile(user);
  const [copied, setCopied] = useState(false);

  // [docs/28 §R5] Tautan baru memakai shareId acak, bukan usernameHash (blind
  // index). Server mengisi shareId saat register/login/GET /me; tanpa itu jangan
  // render QR yang menyesatkan.
  if (!user?.shareId || !isValidShareId(user.shareId)) {
    return null; // Should not happen if data is loaded
  }

  // [docs/30 §30.13 WS-I] Link berbagi = `/u/<shareId>`.
  const shareUrl = buildUsernameLink(window.location.origin, user.shareId);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      toast.success(t('common:actions.copied'));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('common:actions.copy_failed'));
    }
  };

  return (
    <ModalBase isOpen onClose={onClose} title={t('modals:share.title')}>
          <div className="text-center mb-6">
            <p className="text-xs text-text-secondary mt-1 font-mono">{t('modals:share.desc')}</p>
          </div>

          <div className="bg-white p-4 rounded-xl flex items-center justify-center mx-auto w-fit mb-6 shadow-neumorphic-pressed">
            <QRCode value={shareUrl} size={200} level="M" />
          </div>

          <div className="text-center mb-6 flex flex-col items-center">
            <div className="w-16 h-16 rounded-full overflow-hidden shadow-neu-flat-light dark:shadow-neu-flat-dark border-2 border-accent mb-3">
              {profile?.avatarUrl ? (
                <img width="64" height="64" loading="lazy" decoding="async"
                  src={profile.avatarUrl} 
                  alt={t('common:defaults.avatar')}
                  className="w-full h-full object-cover"
                />
              ) : (
                <DefaultAvatar name={profile?.name || 'Anonymous'} id={user?.id} className="w-full h-full" />
              )}
            </div>            <h3 className="font-bold text-lg text-text-primary">{profile?.name || t('common:defaults.encrypted_user')}</h3>
          </div>

          <button 
            onClick={handleCopy}
            className="w-full py-3 rounded-xl bg-bg-main border border-text-secondary/10 text-text-primary font-bold uppercase tracking-wider hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 transition-colors flex items-center justify-center gap-2"
          >
            {copied ? <FiCheck className="text-green-500" /> : <FiCopy />}
            {copied ? t('common:actions.copied_label') : t('common:actions.copy_link')}
          </button>
    </ModalBase>
  );
}
