// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import toast from 'react-hot-toast'
import { parseGroupPermissions, type GroupPermission, type GroupPermissions } from '@nyx/shared'
import { useConversationStore } from '@store/conversation'
import { updateGroupPermissions } from '@lib/groupPermissions'
import { apiErrorTranslator, formatApiOrLocalError } from '@lib/apiErrorText'

const PERMISSION_ROWS: Array<{
  key: keyof GroupPermissions
  labelKey: string
}> = [
  { key: 'sendMessages', labelKey: 'modals:group_info.permissions.send_messages' },
  { key: 'editGroupInfo', labelKey: 'modals:group_info.permissions.edit_group_info' },
  { key: 'addMembers', labelKey: 'modals:group_info.permissions.add_members' }
]

export default function GroupPermissionsCard({
  conversationId,
  isAdmin
}: {
  conversationId: string
  isAdmin: boolean
}) {
  const { t } = useTranslation(['modals', 'common'])
  const { conversation } = useConversationStore(
    useShallow((state) => ({
      conversation: state.conversations.find((c) => c.id === conversationId)
    }))
  )
  const [savingKey, setSavingKey] = useState<keyof GroupPermissions | null>(null)
  const permissions = parseGroupPermissions(
    (conversation?.decryptedMetadata as { permissions?: unknown } | undefined)?.permissions
  )

  const handleChange = async (key: keyof GroupPermissions, value: GroupPermission) => {
    if (!isAdmin || savingKey) return
    setSavingKey(key)
    try {
      await updateGroupPermissions(conversationId, { ...permissions, [key]: value })
      toast.success(t('modals:group_info.permissions.updated'))
    } catch (error: unknown) {
      const message = formatApiOrLocalError(
        error,
        apiErrorTranslator(t),
        t('common:errors.unknown')
      )
      toast.error(t('modals:group_info.permissions.update_failed', { error: message }))
    } finally {
      setSavingKey(null)
    }
  }

  return (
    <div className="bg-bg-surface rounded-xl shadow-neumorphic-convex p-6">
      <h4 className="text-lg font-semibold text-text-primary">
        {t('modals:group_info.permissions.title')}
      </h4>
      <p className="mt-1 text-sm text-text-secondary">
        {isAdmin
          ? t('modals:group_info.permissions.description_admin')
          : t('modals:group_info.permissions.description_member')}
      </p>
      <div className="mt-4 space-y-3">
        {PERMISSION_ROWS.map((row) => (
          <div key={row.key} className="flex items-center justify-between gap-3">
            <label
              htmlFor={`group-permission-${row.key}`}
              className="text-sm font-medium text-text-primary"
            >
              {t(row.labelKey)}
            </label>
            <select
              id={`group-permission-${row.key}`}
              value={permissions[row.key]}
              disabled={!isAdmin || savingKey !== null}
              onChange={(e) =>
                void handleChange(row.key, e.target.value === 'admins' ? 'admins' : 'everyone')
              }
              className="rounded-md bg-bg-main px-2 py-1.5 text-sm text-text-primary shadow-neumorphic-concave focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-60"
            >
              <option value="everyone">{t('modals:group_info.permissions.everyone')}</option>
              <option value="admins">{t('modals:group_info.permissions.admins')}</option>
            </select>
          </div>
        ))}
      </div>
    </div>
  )
}
