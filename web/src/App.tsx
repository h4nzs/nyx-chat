// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { lazy, Suspense } from 'react'
import { BrowserRouter, useLocation } from 'react-router-dom'
import { LoadingScreen } from './components/LoadingScreen'
import { isChatShellPath } from './lib/shellRoutes'

const PublicApp = lazy(() => import('./PublicApp'))
const ChatApp = lazy(() => import('./ChatApp'))

const ShellSwitch = () => {
  const { pathname } = useLocation()
  const chat = isChatShellPath(pathname)
  return <Suspense fallback={<LoadingScreen />}>{chat ? <ChatApp /> : <PublicApp />}</Suspense>
}

export default function App() {
  return (
    <BrowserRouter>
      <ShellSwitch />
    </BrowserRouter>
  )
}
