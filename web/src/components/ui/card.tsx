// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import * as React from 'react'

export function Card({
  children,
  className = ''
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={`
      rounded-xl bg-bg-main 
      shadow-neu-flat dark:shadow-neu-flat-dark 
      border-t border-text-secondary/10 dark:border-white/5 
      ${className}
    `}
    >
      {children}
    </div>
  )
}

export function CardHeader({
  children,
  className = ''
}: {
  children: React.ReactNode
  className?: string
}) {
  return <div className={`mb-2 font-semibold text-lg ${className}`}>{children}</div>
}

export function CardTitle({
  children,
  className = ''
}: {
  children: React.ReactNode
  className?: string
}) {
  return <h2 className={`text-xl font-bold mb-1 ${className}`}>{children}</h2>
}

export function CardContent({
  children,
  className = ''
}: {
  children: React.ReactNode
  className?: string
}) {
  return <div className={className}>{children}</div>
}
