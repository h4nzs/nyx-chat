import DefaultAvatar from "@/components/ui/DefaultAvatar";
import { useState, useMemo } from 'react';
import { useConversationStore } from '@store/conversation';
import { useAuthStore } from '@store/auth';
import { useShallow } from 'zustand/react/shallow';
import { toAbsoluteUrl } from '@utils/url';
import { useUserSearch } from '@hooks/useUserSearch';
import toast from 'react-hot-toast';
import useDynamicIslandStore from '@store/dynamicIsland';
import ModalBase from './ui/ModalBase';
import { FiCheck } from 'react-icons/fi';
import type { UserId, MinimalProfile } from '@nyx/shared';
import { ContactRow, usePickableContacts } from './ContactPicker';
import { useTranslation } from 'react-i18next';
import { apiErrorTranslator, formatApiOrLocalError } from '@lib/apiErrorText';

export default function CreateGroupChat({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['modals', 'common']);
  const [title, setTitle] = useState('');
  const [selectedUsers, setSelectedUsers] = useState<MinimalProfile[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const me = useAuthStore(s => s.user);
  const { createGroup, openConversation } = useConversationStore(useShallow(state => ({
    createGroup: state.createGroup,
    openConversation: state.openConversation,
  })));

  // [T4 UX] Pencarian ter-debounce + stale-guard via hook (dulu: debounce 300ms
  // lebih pendek dari hashUsername ~1.1s → hasil bisa kosong/out-of-order).
  // Filter sendiri/dirinya + yang sudah dipilih dilakukan di memo (bukan di
  // hook — hasil mentah tetap tersedia untuk render future).
  const { results: rawResults, isSearching } = useUserSearch(searchQuery);

  const vaultContacts = usePickableContacts();
  const [showContactList, setShowContactList] = useState(true);
  const userList = useMemo(() => {
    const rawQuery = searchQuery.trim();
    const selectedIdSet = new Set(selectedUsers.map(u => u.id));
    const knownUsers = useConversationStore.getState().conversations.flatMap(c => c.participants);
    return rawResults
      .filter(u => u.id !== me?.id && !selectedIdSet.has(u.id))
      .map(u => {
        const known = knownUsers.find(k => k.id === u.id);
        if (known?.name && known.name !== 'Unknown') {
          return { ...u, name: known.name, username: known.username || rawQuery };
        }
        return { ...u, username: rawQuery, name: rawQuery };
      });
  }, [rawResults, searchQuery, selectedUsers, me?.id]);

  const handleSelectUser = (user: MinimalProfile) => {
    const maxMembers = me?.subscriptionTier === 'SUBSCRIBER' ? 500 : 100;
    // selectedUsers.length is currently selected, +1 for the creator, but let's just use maxMembers - 1 for new selections
    if (selectedUsers.length >= maxMembers - 1) {
      if (me?.subscriptionTier !== 'SUBSCRIBER') {
        useDynamicIslandStore.getState().addActivity({
          type: 'upsell',
          message: `Group limit reached (${maxMembers} max). Upgrade to host 500 members.`
        }, 5000);
      } else {
        toast.error(t('modals:group_info.toasts.limit_reached', { defaultValue: `Group limit reached (${maxMembers} members max).` }));
      }
      return;
    }
    setSelectedUsers(prev => [...prev, user]);
    setSearchQuery('');
  };

  const handleRemoveUser = (userId: UserId) => {
    setSelectedUsers(prev => prev.filter(u => u.id !== userId));
  };

  const handleCreateGroup = async () => {
    if (!title.trim() || selectedUsers.length === 0) {
      return toast.error(t('modals:group_info.toasts.create_failed'));
    }
        setLoading(true);
        try {
      const conversationId = await createGroup(title.trim(), selectedUsers.map(u => u.id));



      openConversation(conversationId);

      toast.success(t('modals:group_info.toasts.created', { name: title }));
      onClose();

    } catch (error: unknown) {
      // [2026-10-27] `error.message` bisa berisi kode mesin 4xx
      // (`SANDBOX_LIMIT_REACHED: …`) — petakan dulu, jangan tampilkan mentah.
      toast.error(
        t('modals:group_info.toasts.create_error', {
          error: formatApiOrLocalError(error, apiErrorTranslator(t), t('common:errors.unknown')),
        })
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalBase
      isOpen={true}
      onClose={onClose}
      title={t('modals:group_info.create_title')}
      footer={(
        <>
          <button type="button" onClick={onClose} disabled={loading} className="px-4 py-2 rounded-lg bg-bg-surface text-text-primary shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all">
            {t('common:actions.cancel')}
          </button>
          <button type="button" onClick={handleCreateGroup} disabled={loading || !title.trim() || selectedUsers.length === 0} className="px-4 py-2 rounded-lg bg-accent text-white shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all">
            {loading ? t('common:actions.creating') : t('common:actions.create_group')}
          </button>
        </>
      )}
    >
      <div className="flex flex-col gap-4">
        <label htmlFor="create-group-name" className="sr-only">{t('modals:edit_group.group_name')}</label>
        <input
          id="create-group-name"
          name="groupName"
          type="text"
          autoComplete="off"
          placeholder={t('modals:edit_group.group_name')}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="w-full input-neumorphic mb-4"
        />

        {/* [P4] Kontak yang pernah bertukar pesan — sorted by trust (verified dulu) */}
        {vaultContacts.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setShowContactList(v => !v)}
              className="flex w-full items-center justify-between px-1 py-2 text-xs font-bold uppercase tracking-wider text-text-secondary hover:text-text-primary transition-colors"
            >
              <span>{t('common:contact_picker_title', { count: vaultContacts.length })}</span>
              <span className={`transition-transform ${showContactList ? 'rotate-180' : ''}`}>▾</span>
            </button>
            {showContactList && (
              <div className="max-h-60 overflow-y-auto custom-scrollbar space-y-2 pr-1">
                {vaultContacts
                  .filter(c => !selectedUsers.some(u => u.id === String(c.userId)))
                  .map(contact => (
                    <ContactRow key={String(contact.userId)} contact={contact} isSelected={false} onSelect={handleSelectUser} />
                  ))}
                {vaultContacts.every(c => selectedUsers.some(u => u.id === String(c.userId))) && (
                  <p className="text-xs text-text-secondary text-center py-3">{t('common:contact_picker_all_selected')}</p>
                )}
              </div>
            )}
          </div>
        )}

        <div className="relative">
          <label htmlFor="create-group-search" className="sr-only">{t('modals:add_participant.search_placeholder')}</label>
          <input
            id="create-group-search"
            name="participantSearch"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('modals:add_participant.search_placeholder')}
            className="w-full input-neumorphic"
          />
          {isSearching && (
            <p className="text-sm text-text-secondary mt-2">{t('modals:add_participant.searching')}</p>
          )}
          {userList.length > 0 && (
            <div className="absolute top-full left-0 right-0 max-h-60 overflow-y-auto z-10 rounded-xl p-2 space-y-2 bg-bg-main/50 backdrop-blur-md shadow-neu-flat dark:shadow-neu-flat-dark border border-text-secondary/10 mt-2">
              {userList.map(user => {
                const isSelected = selectedUsers.some(u => u.id === user.id);
                return (
                  <button
                    key={user.id}
                    type="button"
                    onClick={() => handleSelectUser(user)}
                    className={`
                      relative flex w-full text-left items-center gap-4 p-3 rounded-xl cursor-pointer transition-all duration-300
                      border border-transparent
                      bg-bg-main shadow-[5px_5px_10px_rgba(0,0,0,0.1),-5px_-5px_10px_rgba(255,255,255,0.8)] dark:shadow-[4px_4px_8px_rgba(0,0,0,0.4),-4px_-4px_8px_rgba(255,255,255,0.03)] hover:-translate-y-0.5
                    `}
                  >
                    <div className="relative">
                      {user.avatarUrl ? (
                        <img width="40" height="40" loading="lazy" decoding="async"
                          src={toAbsoluteUrl(user.avatarUrl)}
                          className={`w-10 h-10 rounded-full object-cover transition-all ${isSelected ? 'grayscale-0' : 'grayscale opacity-80'}`}
                          alt={user.name}
                        />
                      ) : (
                        <DefaultAvatar name={user.name} id={user.id} className={`w-10 h-10 transition-all ${isSelected ? 'grayscale-0' : 'grayscale opacity-80'}`} />
                      )}
                      <div className={`
                        absolute -top-1 -right-1 w-4 h-4 rounded-full flex items-center justify-center transition-all duration-300
                        ${isSelected ? 'bg-accent scale-100 shadow-neu-icon' : 'bg-transparent scale-0'}
                      `}>
                        <FiCheck size={10} className="text-white" />
                      </div>
                    </div>

                    <div className="flex-1">
                      <h4 className={`text-sm font-bold transition-colors ${isSelected ? 'text-accent' : 'text-text-primary'}`}>
                        {user.name}
                      </h4>
                      <p className="text-xs text-text-secondary font-mono">@{user.username}</p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-2 min-h-[40px]">
          {selectedUsers.map(user => (
            <div key={user.id} className="flex items-center bg-accent text-accent-foreground rounded-full px-3 py-1 text-sm font-medium">
              <span>{user.name}</span>
              <button
                type="button"
                onClick={() => handleRemoveUser(user.id)}
                aria-label={t('participants.remove_selection')}
                className="ml-2 text-accent-foreground/70 hover:text-accent-foreground font-bold"
              >
                <span aria-hidden="true">&times;</span>
              </button>
            </div>
          ))}
        </div>
      </div>
    </ModalBase>
  );
}
