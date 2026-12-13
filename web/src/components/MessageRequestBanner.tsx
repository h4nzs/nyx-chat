// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { FiShield } from 'react-icons/fi';
import { useTranslation } from 'react-i18next';

/**
 * [docs/44 §44.23 N4] Accept-before-deliver: a 1:1 first contact shows this
 * banner instead of the messages. Accept opens the chat and releases the held
 * rows; decline keeps them hidden. The server enforces the state, so the banner
 * is only the way to answer it.
 */
const MessageRequestBanner = ({ onAccept, onDecline }: { onAccept: () => void; onDecline: () => void }) => {
  const { t } = useTranslation(['chat']);
  return (
    <div className="bg-accent/10 border-y border-accent/20 px-4 py-3 text-accent">
      <div className="flex items-start gap-3">
        <FiShield className="flex-shrink-0 mt-0.5" size={18} />
        <div className="font-mono text-xs flex-1">
          <p className="font-bold uppercase tracking-wider mb-1">{t('banners.message_request')}</p>
          <p className="opacity-90 leading-relaxed">{t('banners.message_request_desc')}</p>
        </div>
        <div className="flex flex-shrink-0 gap-2">
          <button
            type="button"
            onClick={onAccept}
            className="px-3 py-1.5 rounded-lg bg-accent text-white text-2xs font-bold uppercase tracking-wider active:scale-95 transition-all"
          >
            {t('banners.message_request_accept')}
          </button>
          <button
            type="button"
            onClick={onDecline}
            className="px-3 py-1.5 rounded-lg border border-accent/40 text-accent text-2xs font-bold uppercase tracking-wider active:scale-95 transition-all"
          >
            {t('banners.message_request_decline')}
          </button>
        </div>
      </div>
    </div>
  );
};

export default MessageRequestBanner;
