// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import DefaultAvatar from '@/components/ui/DefaultAvatar'
import { toAbsoluteUrl } from '@utils/url'
import { useNavigate } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import useDynamicIslandStore, {
  Activity,
  NotificationActivity,
  UploadActivity
} from '@store/dynamicIsland'
import { FiX, FiMessageSquare, FiUploadCloud } from 'react-icons/fi'
import { useUserProfile } from '@hooks/useUserProfile'
import { useTranslation } from 'react-i18next'

const NotificationView = ({ activity }: { activity: NotificationActivity }) => {
  const { t } = useTranslation(['common'])
  const removeActivity = useDynamicIslandStore((state) => state.removeActivity)
  const navigate = useNavigate()
  const profile = useUserProfile(
    activity.sender as { id: string; encryptedProfile?: string | null }
  )

  const handleClick = () => {
    if (activity.link) {
      navigate(activity.link)
    }
    removeActivity(activity.id)
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="w-full h-full flex text-left items-center gap-3 px-1 cursor-pointer group"
    >
      <div className="relative">
        {profile.avatarUrl ? (
          <img
            width="32"
            height="32"
            loading="lazy"
            decoding="async"
            src={toAbsoluteUrl(profile.avatarUrl)}
            alt={profile.name || t('common:defaults.avatar', 'Avatar')}
            className="w-8 h-8 rounded-full object-cover border border-text-secondary/10"
          />
        ) : (
          <DefaultAvatar
            name={profile.name || t('common:defaults.user')}
            id={activity.sender?.id}
            className="w-8 h-8 border border-text-secondary/10"
          />
        )}
        <div className="absolute -bottom-1 -right-1 bg-accent rounded-full p-0.5 border border-black">
          <FiMessageSquare size={8} className="text-white" />
        </div>
      </div>

      <div className="flex-1 min-w-0 flex flex-col justify-center">
        <div className="flex justify-between items-baseline">
          <p className="text-2xs font-bold text-text-primary uppercase tracking-wider">
            {profile.name || t('common:defaults.user')}
          </p>
          <span className="text-3xs text-text-secondary font-mono">
            {t('common:time.now', 'NOW')}
          </span>
        </div>
        <p className="text-xs text-text-secondary truncate font-medium group-hover:text-text-primary transition-colors">
          {activity.message.includes(':')
            ? activity.message.substring(activity.message.indexOf(':') + 2)
            : activity.message}
        </p>
      </div>
    </button>
  )
}

const UploadView = ({ activity }: { activity: UploadActivity }) => {
  const { t } = useTranslation(['common'])
  const removeActivity = useDynamicIslandStore((state) => state.removeActivity)

  return (
    <div className="w-full h-full flex items-center gap-3 px-1">
      <div className="w-8 h-8 rounded-full bg-black/10 dark:bg-white/10 flex items-center justify-center text-text-secondary">
        <FiUploadCloud size={14} className="animate-pulse" />
      </div>

      <div className="flex-1 min-w-0 flex flex-col justify-center gap-1">
        <div className="flex justify-between items-center">
          <p className="text-2xs font-bold text-text-primary uppercase tracking-wider truncate max-w-[120px]">
            {activity.fileName}
          </p>
          <span className="text-2xs font-mono text-accent">{Math.round(activity.progress)}%</span>
        </div>
        <div className="w-full bg-black/10 dark:bg-white/10 rounded-full h-1 overflow-hidden">
          <motion.div
            className="bg-accent h-full rounded-full shadow-neu-icon"
            initial={{ width: 0 }}
            animate={{ width: `${activity.progress}%` }}
            transition={{ type: 'spring', damping: 20 }}
          />
        </div>
      </div>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          removeActivity(activity.id)
        }}
        aria-label={t('actions.close')}
        className="w-6 h-6 flex items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-black/10 dark:bg-white/10 text-text-secondary hover:text-text-primary transition-all"
      >
        <FiX size={12} />
      </button>
    </div>
  )
}

const DynamicIsland = () => {
  const activities = useDynamicIslandStore((state) => state.activities)
  const currentActivity = activities[0]

  const renderActivity = (activity: Activity) => {
    switch (activity.type) {
      case 'notification':
        return <NotificationView activity={activity} />
      case 'upload':
        return <UploadView activity={activity} />
      default:
        return null
    }
  }

  return (
    <>
      <div className="fixed top-2 left-0 right-0 z-[100] pointer-events-none flex justify-center">
        <AnimatePresence>
          {currentActivity && (
            <motion.div
              key={currentActivity.id}
              initial={{ height: 0, width: 100, opacity: 0, y: -20 }}
              animate={{ height: 48, width: 'auto', opacity: 1, y: 0, minWidth: 300 }}
              exit={{ height: 0, width: 100, opacity: 0, y: -20 }}
              transition={{ type: 'spring', damping: 25, stiffness: 400 }}
              className="
              relative pointer-events-auto overflow-hidden
              bg-bg-main
              rounded-full px-4
              border border-text-secondary/10 dark:border-white/10
              shadow-[0_20px_40px_-10px_rgba(0,0,0,0.3)]
              dark:shadow-[0_20px_40px_-10px_rgba(0,0,0,0.7)]
              flex items-center
            "
            >
              <div className="absolute top-0 left-0 right-0 h-1/2 bg-gradient-to-b from-black/5 dark:from-white/5 to-transparent pointer-events-none" />

              {renderActivity(currentActivity)}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  )
}

export default DynamicIsland
