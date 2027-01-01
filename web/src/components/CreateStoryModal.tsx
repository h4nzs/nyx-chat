// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import DefaultAvatar from '@/components/ui/DefaultAvatar'
import { useState, useMemo, useEffect } from 'react'
import ModalBase from './ui/ModalBase'
import { useStoryStore } from '@store/story'
import { FiImage, FiX, FiEdit3, FiCrop, FiLock, FiUsers, FiTrash2 } from 'react-icons/fi'
import toast from 'react-hot-toast'
import ImageEditorModal from './ImageEditorModal'
import AttachmentCropperModal from './AttachmentCropperModal'
import { useConversationStore } from '@store/conversation'
import { useAuthStore } from '@store/auth'
import { useProfileStore } from '@store/profile'
import { asConversationId, asUserId, getParticipantUserId } from '@nyx/shared'
import { useTranslation } from 'react-i18next'
import {
  deleteStoryList,
  getStoryPrefs,
  listStoryLists,
  saveStoryList,
  saveStoryPrefs,
  type StoryAudience,
  type StoryDistributionList
} from '@lib/storyStorage'
import { validateStoryVideoFile, type StoryMediaError } from '@lib/storyMedia'
import { canUserSendMessages } from '@lib/groupPermissions'

const ContactItem = ({
  contact,
  isSelected,
  onToggle
}: {
  contact: {
    id: string
    encryptedProfile?: string | null
    username?: string
    avatarUrl?: string
    [key: string]: unknown
  }
  isSelected: boolean
  onToggle: () => void
}) => {
  const { t } = useTranslation(['common'])
  const profile = useProfileStore((state) => {
    const cacheKey = contact.encryptedProfile
      ? `${contact.id}_${contact.encryptedProfile.substring(0, 32)}`
      : contact.id
    return state.profiles[cacheKey]
  })

  useEffect(() => {
    if (!profile && contact.encryptedProfile) {
      useProfileStore.getState().decryptAndCache(contact.id, contact.encryptedProfile)
    }
  }, [contact.id, contact.encryptedProfile, profile])

  const name = profile?.name || contact.username || t('common:defaults.user')
  const avatarUrl = profile?.avatarUrl || contact.avatarUrl

  return (
    <label className="flex items-center justify-between p-2 rounded-xl hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 cursor-pointer transition-colors group">
      <div className="flex items-center gap-3">
        {avatarUrl ? (
          <img
            width="36"
            height="36"
            loading="lazy"
            decoding="async"
            src={avatarUrl}
            alt=""
            className="w-9 h-9 rounded-full border border-text-secondary/10 group-hover:border-accent/50 transition-colors object-cover"
          />
        ) : (
          <DefaultAvatar
            name={name}
            id={contact.id}
            className="w-9 h-9 border border-text-secondary/10 group-hover:border-accent/50 transition-colors"
          />
        )}
        <span className="text-sm font-medium text-text-primary">{name}</span>
      </div>
      <input
        type="checkbox"
        checked={isSelected}
        onChange={onToggle}
        className="accent-accent rounded w-5 h-5 cursor-pointer"
      />
    </label>
  )
}

const MEDIA_ERROR_FALLBACKS: Record<StoryMediaError, string> = {
  video_too_large: 'Video is too large for a story.',
  video_too_long: 'Videos for stories must be 30 seconds or shorter.',
  video_unsupported: 'Only MP4 videos are supported for stories.',
  video_unreadable: 'This video could not be read.',
  media_unsupported: 'Only images and videos can be added to a story.'
}

export default function CreateStoryModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(['modals', 'common'])
  const [text, setText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [privacyMode, setPrivacyMode] = useState<StoryAudience>('ALL')
  const [selectedUsers, setSelectedUsers] = useState<string[]>([])
  const [groupIds, setGroupIds] = useState<string[]>([])
  const [allowsReplies, setAllowsReplies] = useState(true)
  const [shareViewReceipts, setShareViewReceipts] = useState(true)
  const [savedLists, setSavedLists] = useState<StoryDistributionList[]>([])
  const [newListName, setNewListName] = useState('')
  const [showPrivacySettings, setShowPrivacySettings] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)

  const [showPaintEditor, setShowPaintEditor] = useState(false)
  const [showCropper, setShowCropper] = useState(false)

  const conversations = useConversationStore((state) => state.conversations)
  const me = useAuthStore((state) => state.user)
  const blockedUserIds = useAuthStore((state) => state.blockedUserIds)
  const isPosting = useStoryStore((state) => state.posting)
  const [vaultContacts, setVaultContacts] = useState<
    Array<{ id: string; encryptedProfile?: string | null }>
  >([])

  useEffect(() => {
    let cancelled = false
    import('@lib/contactStore')
      .then(({ getActiveContacts }) => getActiveContacts())
      .then((contacts) => {
        if (!cancelled)
          setVaultContacts(
            contacts.map((c) => ({ id: c.userId, encryptedProfile: c.encryptedProfile }))
          )
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    Promise.all([getStoryPrefs(), listStoryLists()])
      .then(([prefs, lists]) => {
        if (cancelled) return
        setPrivacyMode(prefs.privacy)
        setSelectedUsers(prefs.selectedUserIds)
        setAllowsReplies(prefs.allowsReplies)
        setShareViewReceipts(prefs.shareViewReceipts)
        setSavedLists(lists)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const contacts = useMemo(() => {
    const map = new Map<
      string,
      {
        id: string
        encryptedProfile?: string | null
        username?: string
        avatarUrl?: string
        [key: string]: unknown
      }
    >()
    vaultContacts.forEach((vc) => {
      map.set(vc.id, { id: vc.id, encryptedProfile: vc.encryptedProfile })
    })
    conversations.forEach((c) => {
      if (!c.isGroup) {
        const other = c.participants.find((p) => getParticipantUserId(p) !== me?.id)
        if (other) {
          const uid = getParticipantUserId(other)
          const previous = map.get(uid)
          map.set(uid, {
            ...previous,
            ...(other as Record<string, unknown>),
            id: uid,
            encryptedProfile:
              (other as { encryptedProfile?: string | null }).encryptedProfile ??
              previous?.encryptedProfile ??
              null
          })
        }
      }
    })
    const blocked = new Set(blockedUserIds.map(String))
    return Array.from(map.values()).filter((u) => !blocked.has(u.id) && u.id !== String(me?.id))
  }, [conversations, me, vaultContacts, blockedUserIds])

  const groups = useMemo(
    () =>
      conversations
        .filter((c) => c.isGroup && canUserSendMessages(String(c.id), String(me?.id ?? '')))
        .map((c) => {
          const meta = c.decryptedMetadata as { title?: string } | undefined
          const maybeNamed = c as unknown as { name?: string }
          return {
            id: String(c.id),
            title: meta?.title || maybeNamed.name || t('modals:create_story.privacy.group_fallback')
          }
        }),
    [conversations, me?.id, t]
  )

  const toggleUser = (id: string) => {
    setSelectedUsers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const toggleGroup = (id: string) => {
    setGroupIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const applyList = (list: StoryDistributionList) => {
    setPrivacyMode('ONLY')
    setSelectedUsers(list.memberIds)
    setAllowsReplies(list.allowsReplies)
  }

  const handleSaveList = async () => {
    const name = newListName.trim()
    if (!name || selectedUsers.length === 0) return
    const list: StoryDistributionList = {
      id: crypto.randomUUID(),
      name,
      memberIds: Array.from(new Set(selectedUsers)),
      allowsReplies,
      createdAt: Date.now()
    }
    try {
      await saveStoryList(list)
      setSavedLists((prev) => [...prev, list])
      setNewListName('')
      toast.success(t('modals:create_story.privacy.list_saved'))
    } catch {
      toast.error(t('modals:create_story.privacy.list_save_failed'))
    }
  }

  const handleDeleteList = async (id: string) => {
    try {
      await deleteStoryList(id)
      setSavedLists((prev) => prev.filter((list) => list.id !== id))
    } catch {
      toast.error(t('modals:create_story.privacy.list_save_failed'))
    }
  }

  const handleSavePrivacy = async () => {
    if (savingSettings) return
    setSavingSettings(true)
    try {
      await saveStoryPrefs({
        privacy: privacyMode,
        selectedUserIds: privacyMode === 'ALL' ? [] : Array.from(new Set(selectedUsers)),
        allowsReplies,
        shareViewReceipts
      })
      setShowPrivacySettings(false)
    } catch {
      toast.error(t('modals:create_story.privacy.save_failed'))
    } finally {
      setSavingSettings(false)
    }
  }

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl)
      }
    }
  }, [previewUrl])

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    if (!f) return
    const verdict = await validateStoryVideoFile(f)
    if (!verdict.ok) {
      toast.error(t(`modals:create_story.${verdict.error}`, MEDIA_ERROR_FALLBACKS[verdict.error]))
      e.target.value = ''
      return
    }
    setFile(f)
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    setPreviewUrl(URL.createObjectURL(f))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isPosting) return
    if (!text.trim() && !file) {
      toast.error(t('modals:create_story.error_empty'))
      return
    }
    const ok = await useStoryStore.getState().postStory({
      file,
      text,
      privacy: privacyMode,
      selectedUserIds: privacyMode === 'ALL' ? [] : selectedUsers.map((id) => asUserId(id)),
      groupConversationIds: groupIds.map((id) => asConversationId(id)),
      allowsReplies,
      shareViewReceipts
    })
    if (ok) onClose()
  }

  const getSafeUrl = (url: string | null) => {
    if (!url) return undefined
    if (url.startsWith('blob:') || url.startsWith('data:')) return url
    return undefined
  }
  const safePreviewUrl = getSafeUrl(previewUrl)

  const privacySummary =
    privacyMode === 'ALL'
      ? t('modals:create_story.privacy.all')
      : privacyMode === 'EXCLUDE'
        ? t('modals:create_story.privacy.exclude', { count: selectedUsers.length })
        : t('modals:create_story.privacy.only', { count: selectedUsers.length })

  return (
    <>
      <ModalBase isOpen={true} onClose={onClose} title={t('modals:create_story.title')}>
        <form onSubmit={handleSubmit} className="space-y-4">
          {safePreviewUrl ? (
            <div className="relative w-full h-48 rounded-xl overflow-hidden bg-black/20 group">
              {file?.type.startsWith('video/') ? (
                <video src={safePreviewUrl} className="w-full h-full object-contain" controls />
              ) : (
                <img
                  width="400"
                  height="192"
                  loading="lazy"
                  decoding="async"
                  src={safePreviewUrl}
                  alt={t('common:defaults.preview', 'Preview')}
                  className="w-full h-full object-contain"
                />
              )}

              <div className="absolute top-2 right-2 flex items-center gap-2 opacity-100 transition-opacity">
                {file?.type.startsWith('image/') && (
                  <>
                    <button
                      type="button"
                      onClick={() => setShowPaintEditor(true)}
                      className="bg-black/60 hover:bg-accent text-white p-2 rounded-full backdrop-blur-md transition-colors"
                      title={t('modals:editor.draw', 'Draw')}
                      aria-label={t('modals:editor.draw', 'Draw')}
                    >
                      <FiEdit3 size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowCropper(true)}
                      className="bg-black/60 hover:bg-accent text-white p-2 rounded-full backdrop-blur-md transition-colors"
                      title={t('modals:editor.crop', 'Crop')}
                      aria-label={t('modals:editor.crop', 'Crop')}
                    >
                      <FiCrop size={14} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setFile(null)
                    setPreviewUrl(null)
                  }}
                  className="bg-black/60 hover:bg-red-500 text-white p-2 rounded-full backdrop-blur-md transition-colors"
                  title={t('modals:editor.remove', 'Remove')}
                  aria-label={t('modals:editor.remove', 'Remove')}
                >
                  <FiX size={14} />
                </button>
              </div>
            </div>
          ) : (
            <label className="flex flex-col items-center justify-center w-full h-32 border-2 border-dashed border-text-secondary/10 rounded-xl hover:border-accent/50 hover:bg-accent/5 transition-all cursor-pointer">
              <FiImage size={32} className="text-text-secondary mb-2" />
              <span className="text-sm text-text-secondary">
                {t('modals:create_story.add_media')}
              </span>
              <input
                type="file"
                className="hidden"
                accept="image/*,video/mp4"
                onChange={handleFileChange}
              />
            </label>
          )}

          <textarea
            aria-label={t('modals:create_story.placeholder')}
            placeholder={t('modals:create_story.placeholder')}
            className="w-full p-4 bg-bg-surface border border-text-secondary/10 rounded-xl shadow-neu-inner text-text-primary focus:outline-none focus:ring-1 focus:ring-accent resize-none h-24"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />

          <div className="flex flex-col pt-2">
            <button
              type="button"
              onClick={() => setShowPrivacySettings(true)}
              className="flex items-center justify-center gap-2 text-xs bg-black/10 dark:bg-white/10 hover:bg-black/20 dark:hover:bg-white/20 px-4 py-2 rounded-full text-text-secondary transition-colors mb-4 mx-auto backdrop-blur-md border border-text-secondary/10 shadow-sm"
            >
              <FiLock size={14} className="text-accent" />
              <span className="font-medium">
                {privacySummary}
                {groupIds.length > 0
                  ? ` · ${t('modals:create_story.privacy.groups_count', { count: groupIds.length })}`
                  : ''}
              </span>
            </button>

            <button
              type="submit"
              disabled={isPosting}
              className="w-full py-3 bg-accent text-white font-bold rounded-xl shadow-neu-icon hover:scale-[1.02] active:scale-[0.98] transition-all disabled:opacity-60 disabled:hover:scale-100 disabled:cursor-not-allowed"
            >
              {isPosting
                ? t('common:actions.processing', 'Processing...')
                : t('modals:create_story.post_button')}
            </button>
          </div>
        </form>

        {showPaintEditor && file && previewUrl && (
          <ImageEditorModal
            file={file}
            onSave={(f) => {
              setFile(f)
              setPreviewUrl(URL.createObjectURL(f))
              setShowPaintEditor(false)
            }}
            onCancel={() => setShowPaintEditor(false)}
          />
        )}

        {showCropper && file && previewUrl && (
          <AttachmentCropperModal
            file={file}
            url={previewUrl}
            onSave={(f) => {
              setFile(f)
              setPreviewUrl(URL.createObjectURL(f))
              setShowCropper(false)
            }}
            onClose={() => setShowCropper(false)}
          />
        )}
      </ModalBase>

      {showPrivacySettings && (
        <div className="fixed inset-0 z-[150] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in zoom-in-95 duration-200">
          <div className="bg-bg-main w-full max-w-sm rounded-3xl border border-text-secondary/10 flex flex-col max-h-[85vh] shadow-2xl overflow-hidden">
            <div className="p-5 border-b border-text-secondary/10 flex justify-between items-center bg-black/20">
              <div className="flex items-center gap-2">
                <FiUsers className="text-accent" size={20} />
                <h3 className="font-bold text-text-primary text-lg">
                  {t('modals:create_story.privacy.label')}
                </h3>
              </div>
              <button
                onClick={() => setShowPrivacySettings(false)}
                aria-label={t('common:actions.close')}
                className="text-text-secondary hover:text-text-primary p-1 bg-black/5 dark:bg-white/5 rounded-full transition-colors"
              >
                <FiX size={18} aria-hidden="true" />
              </button>
            </div>

            <div className="p-2 flex flex-col overflow-y-auto custom-scrollbar">
              <div className="p-3 space-y-2">
                <label className="flex items-center justify-between cursor-pointer p-3 rounded-xl hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 transition-colors border border-transparent hover:border-text-secondary/10">
                  <span className="text-text-primary font-medium">
                    {t('modals:create_story.privacy.option_all')}
                  </span>
                  <input
                    type="radio"
                    name="privacy"
                    checked={privacyMode === 'ALL'}
                    onChange={() => {
                      setPrivacyMode('ALL')
                      setSelectedUsers([])
                    }}
                    className="accent-accent w-5 h-5"
                  />
                </label>
                <label className="flex items-center justify-between cursor-pointer p-3 rounded-xl hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 transition-colors border border-transparent hover:border-text-secondary/10">
                  <span className="text-text-primary font-medium">
                    {t('modals:create_story.privacy.option_exclude')}
                  </span>
                  <input
                    type="radio"
                    name="privacy"
                    checked={privacyMode === 'EXCLUDE'}
                    onChange={() => {
                      setPrivacyMode('EXCLUDE')
                      setSelectedUsers([])
                    }}
                    className="accent-accent w-5 h-5"
                  />
                </label>
                <label className="flex items-center justify-between cursor-pointer p-3 rounded-xl hover:bg-black/5 dark:hover:bg-black/5 dark:bg-white/5 transition-colors border border-transparent hover:border-text-secondary/10">
                  <span className="text-text-primary font-medium">
                    {t('modals:create_story.privacy.option_only')}
                  </span>
                  <input
                    type="radio"
                    name="privacy"
                    checked={privacyMode === 'ONLY'}
                    onChange={() => {
                      setPrivacyMode('ONLY')
                      setSelectedUsers([])
                    }}
                    className="accent-accent w-5 h-5"
                  />
                </label>

                <label className="flex items-center justify-between cursor-pointer p-3 rounded-xl hover:bg-black/5 dark:hover:bg-white/5 transition-colors">
                  <span className="text-sm text-text-primary">
                    {t('modals:create_story.privacy.allow_replies')}
                  </span>
                  <input
                    type="checkbox"
                    checked={allowsReplies}
                    onChange={(e) => setAllowsReplies(e.target.checked)}
                    className="accent-accent w-5 h-5"
                  />
                </label>
                <label className="flex items-center justify-between cursor-pointer p-3 rounded-xl hover:bg-black/5 dark:hover:bg-white/5 transition-colors">
                  <span className="text-sm text-text-primary">
                    {t('modals:create_story.privacy.share_view_receipts')}
                  </span>
                  <input
                    type="checkbox"
                    checked={shareViewReceipts}
                    onChange={(e) => setShareViewReceipts(e.target.checked)}
                    className="accent-accent w-5 h-5"
                  />
                </label>
              </div>

              {savedLists.length > 0 && (
                <div className="mt-2 border-t border-text-secondary/10 pt-4 px-3">
                  <p className="text-2xs font-bold text-text-secondary mb-3 uppercase tracking-wider px-2">
                    {t('modals:create_story.privacy.lists')}
                  </p>
                  <div className="space-y-1">
                    {savedLists.map((list) => (
                      <div
                        key={list.id}
                        className="flex items-center justify-between gap-2 p-2 rounded-xl bg-black/5 dark:bg-white/5"
                      >
                        <button
                          type="button"
                          onClick={() => applyList(list)}
                          className="flex-1 text-left text-sm text-text-primary hover:text-accent transition-colors"
                        >
                          {list.name} ({list.memberIds.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteList(list.id)}
                          aria-label={t('common:actions.delete', 'Delete')}
                          className="p-1.5 text-text-secondary hover:text-red-500 transition-colors"
                        >
                          <FiTrash2 size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {selectedUsers.length > 0 && (
                <div className="mt-2 border-t border-text-secondary/10 pt-4 px-3">
                  <p className="text-2xs font-bold text-text-secondary mb-2 uppercase tracking-wider px-2">
                    {t('modals:create_story.privacy.save_list')}
                  </p>
                  <div className="flex gap-2 px-2">
                    <input
                      type="text"
                      value={newListName}
                      onChange={(e) => setNewListName(e.target.value)}
                      placeholder={t('modals:create_story.privacy.list_name_placeholder')}
                      className="flex-1 min-w-0 text-sm px-3 py-2 rounded-lg bg-bg-surface border border-text-secondary/10 text-text-primary focus:outline-none focus:ring-1 focus:ring-accent"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSaveList()}
                      disabled={!newListName.trim()}
                      className="text-xs font-bold px-3 py-2 rounded-lg bg-accent/10 text-accent hover:bg-accent/20 disabled:opacity-40 transition-colors"
                    >
                      {t('modals:create_story.privacy.save_list_button')}
                    </button>
                  </div>
                </div>
              )}

              {privacyMode !== 'ALL' && (
                <div className="mt-2 border-t border-text-secondary/10 pt-4 px-3">
                  <p className="text-2xs font-bold text-text-secondary mb-3 uppercase tracking-wider px-2">
                    {t('modals:create_story.privacy.select_contacts')}
                  </p>
                  <div className="space-y-1">
                    {contacts.map((contact) => (
                      <ContactItem
                        key={contact.id}
                        contact={contact}
                        isSelected={selectedUsers.includes(contact.id)}
                        onToggle={() => toggleUser(contact.id)}
                      />
                    ))}
                    {contacts.length === 0 ? (
                      <p className="text-xs text-text-secondary text-center py-6">
                        {t('modals:create_story.privacy.no_contacts')}
                      </p>
                    ) : null}
                  </div>
                </div>
              )}

              {groups.length > 0 && (
                <div className="mt-2 border-t border-text-secondary/10 pt-4 px-3">
                  <p className="text-2xs font-bold text-text-secondary mb-3 uppercase tracking-wider px-2">
                    {t('modals:create_story.privacy.select_groups')}
                  </p>
                  <div className="space-y-1">
                    {groups.map((group) => (
                      <label
                        key={group.id}
                        className="flex items-center justify-between p-2 rounded-xl hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer transition-colors"
                      >
                        <span className="text-sm font-medium text-text-primary">{group.title}</span>
                        <input
                          type="checkbox"
                          checked={groupIds.includes(group.id)}
                          onChange={() => toggleGroup(group.id)}
                          className="accent-accent rounded w-5 h-5 cursor-pointer"
                        />
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 border-t border-text-secondary/10 bg-black/40">
              <button
                type="button"
                onClick={() => void handleSavePrivacy()}
                disabled={savingSettings}
                className="w-full bg-accent text-white py-3.5 rounded-2xl font-bold shadow-neu-pressed hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-60"
              >
                {t('modals:create_story.privacy.save')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
