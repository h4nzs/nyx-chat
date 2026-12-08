import { useState, useRef, ChangeEvent, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuthStore, type User } from '@store/auth';
import { useShallow } from 'zustand/react/shallow';
import { authFetch } from '@lib/api';
import { apiErrorTranslator, formatApiError } from '@lib/apiErrorText';
import { toAbsoluteUrl } from '@utils/url';
import { FiEdit2, FiShield, FiCpu, FiGlobe, FiActivity, FiKey, FiCheck, FiArrowLeft } from 'react-icons/fi';
import { toast } from 'react-hot-toast';

import { useUserProfile } from '@hooks/useUserProfile';
import type { UserId, ProfileUser } from '@nyx/shared';
import { asUserId } from '@nyx/shared';
import DefaultAvatar from '@/components/ui/DefaultAvatar';

export default function ProfilePage() {
  const { t } = useTranslation(['settings', 'common']);
  const { userId: rawUserId } = useParams<{ userId: string }>();
  const userId = rawUserId ? asUserId(rawUserId) : undefined;
  
  const navigate = useNavigate();
  const { user: me, updateProfile, updateAvatar } = useAuthStore(useShallow(s => ({
    user: s.user, updateProfile: s.updateProfile, updateAvatar: s.updateAvatar
  })));
  
  const [profileUser, setProfileUser] = useState<ProfileUser | null>(null);
  const profile = useUserProfile(profileUser);
  const [name, setName] = useState('');
  const [bio, setBio] = useState('');
  const [isEditing, setIsEditing] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isFetching, setIsFetching] = useState(true);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isMe = me?.id === userId;

  useEffect(() => {
    const fetchUser = async () => {
      if (!userId) return;
      setIsFetching(true);
      try {
        if (isMe && me) {
          setProfileUser(me);
        } else {
          const userData = await authFetch<ProfileUser>(`/api/users/${userId}`);
          setProfileUser(userData);
        }
      } catch (e) {
        toast.error(formatApiError(e, apiErrorTranslator(t)));
      } finally {
        setIsFetching(false);
      }
    };
    fetchUser();
  }, [userId, me, isMe]);

  useEffect(() => {
    if (profile && profile.name !== "Encrypted User" && profile.name !== "Unknown") {
       setName(profile.name);
       setBio(profile.description || '');
    }
  }, [profile]);

  const stats = [
    { 
      label: t('settings:profile_page.security_clearance'), 
      value: profileUser?.isVerified ? t('settings:identity.verified') : t('settings:identity.unverified', 'UNVERIFIED'), 
      color: profileUser?.isVerified ? 'text-emerald-500' : 'text-yellow-500', 
      icon: FiShield 
    },
    { 
      label: t('settings:profile_page.encryption_protocol'), 
      value: profileUser?.pqPublicKey ? t('settings:profile_page.active') : t('settings:profile_page.inactive', 'INACTIVE'), 
      color: profileUser?.pqPublicKey ? 'text-accent' : 'text-red-500', 
      icon: FiKey 
    },
    { 
      label: t('common:profile.home_server'), 
      value: 'ap-southeast-1', // Nama region server biasanya tidak diterjemahkan
      color: 'text-blue-500', 
      icon: FiGlobe 
    },
    { 
      label: t('common:profile.session_status'), 
      value: t('common:profile.encrypted'), 
      color: 'text-emerald-500', 
      icon: FiActivity 
    },
  ];

  const handleSave = async () => {
    setIsEditing(false);
    toast(t('common:profile.editing_notice'), { icon: 'ℹ️' });
  };

  const handleAvatarUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    // Editing moved to Settings
  };

  if (isFetching) return <div className="h-full flex items-center justify-center bg-bg-main"><div className="animate-spin rounded-full h-8 w-8 border-t-2 border-accent"></div></div>;
  if (!profileUser) return <div className="h-full flex items-center justify-center bg-bg-main text-text-secondary">{t('common:profile.user_not_found')}</div>;

  return (
    <div className="h-full overflow-y-auto bg-bg-main p-4 md:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        
        {/* HEADER: Operator Status */}
        <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 border-b border-black/5 dark:border-white/5 pb-6">
          <div className="flex items-center gap-4">
            <button 
              onClick={() => navigate(-1)}
              aria-label={t('common:actions.back')}
              className="p-3 rounded-full bg-bg-main shadow-neu-flat dark:shadow-neu-flat-dark active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark hover:text-accent transition-all"
            >
              <FiArrowLeft aria-hidden="true" />
            </button>
            <div>
              <h1 className="text-3xl md:text-4xl font-black uppercase tracking-tighter text-text-primary">
                {t('settings:profile_page.title')}
              </h1>
              <p className="font-mono text-xs text-text-secondary uppercase tracking-widest mt-1">
                ID: {profileUser.id.substring(0, 8)}-{profileUser.id.substring(profileUser.id.length - 4)} • <span className="text-emerald-500">{t('settings:profile_page.active')}</span>
              </p>
            </div>
          </div>
          
          {isMe && (
            <div className="flex gap-3">
                 <button 
                   onClick={() => navigate('/settings')}
                   className="flex items-center gap-2 px-6 py-2 bg-bg-main text-text-primary rounded-lg font-bold shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent active:shadow-neu-pressed transition-all"
                 >
                   <FiEdit2 size={16} />
                   {t('settings:profile_page.edit_record')}
                 </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          
          {/* COLUMN 1: Visual ID Card */}
          <div className="lg:col-span-1 space-y-6">
            <div className="bg-bg-main rounded-2xl p-6 shadow-neu-flat dark:shadow-neu-flat-dark border border-text-secondary/10 dark:border-white/5 text-center relative overflow-hidden group">
              {/* ID Badge Aesthetics */}
              <div className="absolute top-0 left-0 w-full h-1 bg-accent/50" />
              <div className="absolute top-4 right-4 w-2 h-2 rounded-full bg-emerald-500 animate-pulse shadow-[0_0_10px_#10b981]" />
              
              <div className="relative mx-auto w-40 h-40 mb-4">
                <div className="w-full h-full rounded-full p-2 bg-bg-main shadow-neu-pressed dark:shadow-neu-pressed-dark">
                  {profile.avatarUrl ? (
                    <img width="160" height="160" loading="lazy" decoding="async"
                      src={toAbsoluteUrl(profile.avatarUrl)}
                      alt={profile.name || t('common:page_titles.profile')}
                      className="w-full h-full rounded-full object-cover"
                    />
                  ) : (
                    <DefaultAvatar 
                      name={profile.name || "Profile"} 
                      id={profileUser.id}
                      className="w-full h-full" 
                    />
                  )}
                </div>
              </div>

              <h2 className="text-xl font-black text-text-primary uppercase tracking-tight">{profile.name}</h2>
              {profileUser.isVerified && (
                <div className="mt-2 inline-block px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-500 text-2xs font-bold tracking-widest uppercase">
                  {t('common:profile.verified_operator')}
                </div>
              )}
            </div>

            {/* Technical Stats Widget */}
            <div className="bg-bg-main rounded-xl p-5 shadow-neu-flat dark:shadow-neu-flat-dark border border-text-secondary/10 dark:border-white/5">
              <h3 className="text-xs font-black uppercase tracking-widest text-text-secondary mb-4 flex items-center gap-2">
                <FiCpu /> {t('common:profile.system_telemetry')}
              </h3>
              <div className="space-y-4">
                {stats.map((stat) => (
                  <div key={stat.label} className="flex items-center justify-between p-3 rounded-lg bg-bg-surface/10 border border-black/5 dark:border-white/5">
                    <div className="flex items-center gap-3">
                      <div className={`p-2 rounded bg-bg-main ${stat.color} bg-opacity-10 shadow-neu-pressed dark:shadow-neu-pressed-dark`}>
                        <stat.icon size={14} className={stat.color} />
                      </div>
                      <span className="text-xs font-bold text-text-secondary uppercase">{stat.label}</span>
                    </div>
                    <span className={`text-xs font-mono font-bold ${stat.color}`}>{stat.value}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* COLUMN 2: Data Entry */}
          <div className="lg:col-span-2 space-y-6">
            <div className="bg-bg-main rounded-2xl p-8 shadow-neu-flat dark:shadow-neu-flat-dark border border-text-secondary/10 dark:border-white/5">
              <h3 className="text-xs font-black uppercase tracking-widest text-text-secondary mb-6 border-b border-black/5 dark:border-white/5 pb-2">
                {t('common:profile.bio_data')}
              </h3>
              
              <div className="space-y-6">
                <div className="space-y-2">
                  <label htmlFor="profile-display-name" className="text-xs font-bold uppercase text-text-secondary ml-1">{t('settings:identity.display_name')}</label>
                  <input
                    id="profile-display-name"
                    name="name"
                    type="text"
                    autoComplete="name"
                    value={name}
                    disabled={!isEditing}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full bg-bg-main rounded-xl px-4 py-3 font-bold text-text-primary outline-none border-none shadow-neu-pressed dark:shadow-neu-pressed-dark focus:ring-1 focus:ring-accent/50 disabled:opacity-60 disabled:cursor-not-allowed transition-all"
                  />
                </div>

                <div className="space-y-2">
                  <label htmlFor="profile-bio" className="text-xs font-bold uppercase text-text-secondary ml-1">{t('settings:identity.bio')}</label>
                  <textarea
                    id="profile-bio"
                    name="bio"
                    value={bio}
                    disabled={!isEditing}
                    onChange={(e) => setBio(e.target.value)}
                    rows={4}
                    className="w-full bg-bg-main rounded-xl px-4 py-3 font-medium text-text-primary outline-none border-none shadow-neu-pressed dark:shadow-neu-pressed-dark focus:ring-1 focus:ring-accent/50 disabled:opacity-60 disabled:cursor-not-allowed resize-none transition-all"
                  />
                </div>
              </div>
            </div>

            {/* Advanced: Public Key Visualization */}
            <div className="bg-bg-main rounded-2xl p-8 shadow-neu-flat dark:shadow-neu-flat-dark border border-text-secondary/10 dark:border-white/5 overflow-hidden relative">
              <div className="absolute top-0 right-0 p-4 opacity-10">
                <FiKey size={100} />
              </div>
              <h3 className="text-xs font-black uppercase tracking-widest text-text-secondary mb-4">
                {t('settings:profile_page.public_key')}
              </h3>
              <div className="font-mono text-2xs leading-relaxed text-text-secondary break-all bg-black/5 dark:bg-black/20 p-4 rounded-lg border border-black/5 dark:border-white/5 shadow-neu-pressed dark:shadow-neu-pressed-dark">
                {profileUser.pqPublicKey || t('common:profile.key_not_generated')}
              </div>
              {isMe && (
                <div className="mt-4 flex gap-4">
                   <button className="text-xs font-bold text-accent hover:underline uppercase tracking-wide">
                     {t('common:profile.refresh_keys')}
                   </button>
                   <button className="text-xs font-bold text-red-500 hover:underline uppercase tracking-wide">
                     {t('common:profile.revoke_access')}
                   </button>
                </div>
              )}
            </div>
          </div>
        </div>

      </div>
    </div>
  );
}
