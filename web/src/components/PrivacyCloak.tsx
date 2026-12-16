// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { FiShield } from 'react-icons/fi';
import { useTranslation } from 'react-i18next';

export default function PrivacyCloak() {
  const { t } = useTranslation('common');
  const [isCloaked, setIsCloaked] = useState(false);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden || document.visibilityState === 'hidden') {
        setIsCloaked(true);
      } else {
        setIsCloaked(false);
      }
    };

    const handleBlur = () => setIsCloaked(true);
    const handleFocus = () => {
      if (!document.hidden) {
        setIsCloaked(false);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);

    if (document.hidden) setIsCloaked(true);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
    };
  }, []);

  return (
    <AnimatePresence>
      {isCloaked && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.1 }}
          className="fixed inset-0 z-[999999] bg-bg-main flex flex-col items-center justify-center backdrop-blur-xl"
          style={{ 
            pointerEvents: 'none', 
            overscrollBehavior: 'none' 
          }}
        >
          <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.02)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.02)_1px,transparent_1px)] bg-[size:20px_20px] pointer-events-none"></div>

          <motion.div 
            initial={{ scale: 0.9, y: 20 }}
            animate={{ scale: 1, y: 0 }}
            transition={{ type: "spring", stiffness: 300, damping: 20 }}
            className="flex flex-col items-center gap-6 relative z-10"
          >
            <div className="w-24 h-24 rounded-full bg-bg-surface border border-text-secondary/10 shadow-2xl flex items-center justify-center text-accent">
              <FiShield size={48} className="animate-pulse" />
            </div>
            
            <div className="text-center space-y-2">
              <h1 className="text-3xl font-black tracking-widest uppercase text-text-primary drop-shadow-md">NYX</h1>
              <p className="text-sm font-mono text-text-secondary uppercase tracking-widest flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-accent animate-ping"></span>
                {t('status.secure_context_locked', 'Secure Context Locked')}
              </p>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}