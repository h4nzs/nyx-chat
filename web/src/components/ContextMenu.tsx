import { useEffect, useRef, useState, Suspense, lazy } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useContextMenuStore } from '../store/contextMenu';
import { useShallow } from 'zustand/react/shallow';
import clsx from 'clsx';
import { FiPlus, FiChevronLeft } from 'react-icons/fi';
import { useThemeStore } from '@store/theme';
import { useTranslation } from 'react-i18next';

// emoji-picker-react (~250 KB) hanya dibutuhkan saat panel reaksi dibuka.
const EmojiPickerPanel = lazy(() => import('./EmojiPickerPanel'));

export default function ContextMenu() {
  const { t } = useTranslation(['common']);
  const { isOpen, x, y, options, reactions, closeMenu } = useContextMenuStore(useShallow(s => ({
    isOpen: s.isOpen, x: s.x, y: s.y, options: s.options, reactions: s.reactions, closeMenu: s.closeMenu
  })));
  const theme = useThemeStore(s => s.theme);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const [showAllEmojis, setShowAllEmojis] = useState(false);

  useEffect(() => {
    if (isOpen && menuRef.current) {
      setShowAllEmojis(false); // Reset to quick reactions
      const menuWidth = menuRef.current.offsetWidth;
      const menuHeight = menuRef.current.offsetHeight;
      const windowWidth = window.innerWidth;
      const windowHeight = window.innerHeight;

      let newLeft = x;
      let newTop = y;

      // Intelligent Edge Detection
      if (x + menuWidth > windowWidth - 16) {
        newLeft = x - menuWidth;
      }
      if (y + menuHeight > windowHeight - 16) {
        newTop = y - menuHeight;
      }

      // Ensure it doesn't go off-screen to the top/left
      newLeft = Math.max(16, newLeft);
      newTop = Math.max(16, newTop);

      setPosition({ left: newLeft, top: newTop });
    }
  }, [isOpen, x, y, options, reactions]);

  // Fokuskan item pertama saat menu dibuka, supaya keyboard user tidak
  // tertinggal di elemen pemicu (yang bisa saja sudah hilang dari DOM).
  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [isOpen]);

  // Click outside to close
  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeMenu();
      }
    };
    
    // Slight delay to prevent immediate closure if the trigger click propagated
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('touchstart', handleClickOutside);
    }, 10);

    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [isOpen, closeMenu]);

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          ref={menuRef}
          role="menu"
          tabIndex={-1}
          aria-label={t('common:actions.more_actions', 'More actions')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeMenu();
              return;
            }
            // Tab moves focus out of the menu, which closes it (ARIA menu
            // pattern). Do not preventDefault: the focus must actually move.
            if (event.key === 'Tab') {
              closeMenu();
              return;
            }
            const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
              .filter((item) => item.getAttribute('aria-disabled') !== 'true');
            if (items.length === 0) return;
            if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
              return;
            }
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const current = items.indexOf(document.activeElement as HTMLElement);
            const next = event.key === 'ArrowDown'
              ? (current + 1 + items.length) % items.length
              : (current - 1 + items.length) % items.length;
            items[next]?.focus();
          }}
          initial={{ opacity: 0, scale: 0.95, filter: 'blur(4px)' }}
          animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
          exit={{ opacity: 0, scale: 0.95, filter: 'blur(4px)' }}
          transition={{ duration: 0.15, ease: 'easeOut' }}
          style={{ top: position.top, left: position.left }}
          className="fixed z-[100] min-w-[200px] flex flex-col rounded-2xl
                     bg-bg-main/80 backdrop-blur-xl
                     border border-black/10 dark:border-white/10 dark:border-white/10
                     shadow-[0_8px_32px_rgba(0,0,0,0.25)]
                     dark:shadow-[0_8px_32px_rgba(0,0,0,0.5)]
                     overflow-hidden"
        >
          {showAllEmojis ? (
            /* EXPANDED EMOJI PICKER */
            <motion.div 
               initial={{ height: 0, opacity: 0 }} 
               animate={{ height: 'auto', opacity: 1 }} 
               className="flex flex-col"
            >
               <div className="flex items-center p-2 border-b border-text-secondary/10 bg-secondary/30">
                  <button 
                     type="button"
                     role="menuitem"
                     aria-label={t('common:actions.back', 'Back')}
                     onClick={() => setShowAllEmojis(false)}
                     className="p-2 rounded-full hover:bg-black/10 dark:hover:bg-black/10 dark:bg-white/10 text-text-secondary transition-colors"
                  >
                     <FiChevronLeft size={18} />
                  </button>
                  <span className="text-xs font-bold text-text-secondary uppercase tracking-wider ml-2">{t('context_menu.all_reactions')}</span>
               </div>
               <div className="p-1">
                 <Suspense fallback={<div className="w-[300px] h-[400px] flex items-center justify-center text-text-secondary">{t('actions.loading')}</div>}>
                   <EmojiPickerPanel
                      dark={theme === 'dark'}
                      onPick={(emoji) => {
                         const handler = (window as unknown as { currentReactionHandler?: (emoji: string) => void }).currentReactionHandler;
                         if (typeof handler === 'function') handler(emoji);
                         closeMenu();
                      }}
                      compact
                      width={300}
                      height={400}
                   />
                 </Suspense>
               </div>
            </motion.div>
          ) : (
            /* DEFAULT QUICK REACTIONS & OPTIONS */
            <>
              {/* Reactions Row */}
              {reactions && reactions.length > 0 && (
                <div className="flex items-center justify-between p-2 border-b border-black/5 dark:border-white/5 bg-secondary/30">
                  {reactions.map((reaction) => (
                    <button
                      key={reaction.emoji}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        reaction.onClick();
                        closeMenu();
                      }}
                      className="p-2 rounded-full hover:bg-accent/20 hover:scale-110 active:scale-95 transition-all text-xl"
                    >
                      {reaction.emoji}
                    </button>
                  ))}
                  
                  {/* EXPAND BUTTON */}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setShowAllEmojis(true)}
                    className="p-2.5 rounded-full hover:bg-black/10 dark:hover:bg-black/10 dark:bg-white/10 hover:scale-110 active:scale-95 transition-all text-text-secondary shadow-neumorphic-convex-sm flex items-center justify-center ml-1 bg-black/5 dark:bg-white/5"
                    title={t('common:actions.more_reactions', 'More Reactions')}
                    aria-label={t('common:actions.more_reactions', 'More Reactions')}
                  >
                    <FiPlus size={16} />
                  </button>
                </div>
              )}

              {/* Options */}
              <div className="flex flex-col py-1">
                {options.map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      option.onClick();
                      closeMenu();
                    }}
                    className={clsx(
                      "flex items-center gap-3 px-4 py-2.5 text-sm font-semibold transition-colors",
                      option.destructive
                        ? "text-red-500 hover:bg-red-500/10"
                        : "text-text-primary hover:bg-black/10 dark:hover:bg-black/10 dark:bg-white/10 dark:hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5"
                    )}
                  >
                    {option.icon && <span className="opacity-80">{option.icon}</span>}
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
