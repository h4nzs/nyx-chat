// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect } from 'react';
import { FiCheckCircle, FiXCircle, FiLoader, FiShield, FiBell, FiCamera } from 'react-icons/fi';
import ModalBase from './ui/ModalBase';
import { useAuthStore } from '@store/auth';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

type PermStatus = 'idle' | 'loading' | 'granted' | 'denied';

export default function SystemInitModal() {
  const { t } = useTranslation('modals');
  const [isVisible, setIsVisible] = useState(false);
  const [notifStatus, setNotifStatus] = useState<PermStatus>('idle');
  const [mediaStatus, setMediaStatus] = useState<PermStatus>('idle');

  const user = useAuthStore(state => state.user);
  const location = useLocation();

  useEffect(() => {
    if (!user) {
      setIsVisible(false);
      return;
    }

    const justRegistered = sessionStorage.getItem('nyx_just_registered');
    if (justRegistered === 'true') {
      sessionStorage.removeItem('nyx_just_registered');
      setIsVisible(false);
      return;
    }

    const publicRoutes = ['/login', '/register', '/restore', '/help', '/privacy'];
    if (publicRoutes.some(route => location.pathname.startsWith(route))) {
      setIsVisible(false);
      return;
    }

    if (location.pathname.startsWith('/drop') || user.role === 'GUEST' || user.id.startsWith('guest_')) {
      setIsVisible(false);
      return;
    }

    const hasInit = localStorage.getItem('nyx_sys_init');
    if (!hasInit) setIsVisible(true);
  }, [user, location]);

  const close = () => {
    localStorage.setItem('nyx_sys_init', 'true');
    setIsVisible(false);
  };

  const requestPermissions = async () => {
    setNotifStatus('loading');
    try {
      const nPerm = await Notification.requestPermission();
      setNotifStatus(nPerm === 'granted' ? 'granted' : 'denied');
    } catch {
      setNotifStatus('denied');
    }

    setMediaStatus('loading');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      stream.getTracks().forEach(track => track.stop());
      setMediaStatus('granted');
    } catch {
      setMediaStatus('denied');
    }

    setTimeout(close, 1500);
  };

  if (!isVisible) return null;

  const renderIcon = (status: PermStatus) => {
    if (status === 'loading') return <FiLoader className="animate-spin text-accent" />;
    if (status === 'granted') return <FiCheckCircle className="text-green-500" />;
    if (status === 'denied') return <FiXCircle className="text-red-500" />;
    return <div className="w-4 h-4 rounded-full border-2 border-text-secondary/50" />;
  };

  return (
    <ModalBase isOpen onClose={close} title={t('system_init.title')}>
          <div className="flex items-center justify-center mb-6 text-accent">
             <FiShield size={28} />
          </div>

          <p className="text-text-secondary text-sm mb-8 leading-relaxed">
            {t('system_init.desc')}
          </p>

          <div className="space-y-4 mb-8 font-mono text-sm">
            <div className="flex items-center justify-between p-3 rounded-lg bg-bg-main border border-text-secondary/10">
               <div className="flex items-center gap-3">
                 <FiBell className="text-text-primary" />
                 <span>{t('system_init.push_notif')}</span>
               </div>
               {renderIcon(notifStatus)}
            </div>
            
            <div className="flex items-center justify-between p-3 rounded-lg bg-bg-main border border-text-secondary/10">
               <div className="flex items-center gap-3">
                 <FiCamera className="text-text-primary" />
                 <span>{t('system_init.camera_mic')}</span>
               </div>
               {renderIcon(mediaStatus)}
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <button 
              onClick={requestPermissions}
              disabled={notifStatus === 'loading' || mediaStatus === 'loading'}
              className="w-full py-3 rounded-xl bg-accent text-white font-bold uppercase tracking-wider hover:bg-indigo-600 transition-colors disabled:opacity-50"
            >
              {notifStatus === 'loading' || mediaStatus === 'loading' ? t('system_init.calibrate') : t('system_init.authorize')}
            </button>
            <button 
              onClick={close}
              className="w-full py-3 rounded-xl text-text-secondary font-bold text-sm uppercase tracking-wider hover:text-text-primary transition-colors"
            >
              {t('system_init.skip')}
            </button>
          </div>
    </ModalBase>
  );
}
