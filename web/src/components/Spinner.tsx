// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import clsx from 'clsx'
import { useTranslation } from 'react-i18next'

interface SpinnerProps {
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

export function Spinner({ size = 'md', className }: SpinnerProps) {
  const { t } = useTranslation('common')
  const sizeClass = {
    sm: 'w-4 h-4',
    md: 'w-6 h-6',
    lg: 'w-8 h-8'
  }[size]

  return (
    <div
      className={clsx(
        'nyx-spinner inline-block rounded-full border-2 border-solid border-accent border-r-transparent align-[-0.125em]',
        sizeClass,
        className
      )}
      role="status"
    >
      <span className="!absolute !-m-px !h-px !w-px !overflow-hidden !whitespace-nowrap !border-0 !p-0 ![clip:rect(0,0,0,0)]">
        {t('actions.loading', 'Loading...')}
      </span>
    </div>
  )
}
