// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect } from 'react'
import { useAuthStore } from '@store/auth'
import { createLogger } from '@lib/logger'

const logger = createLogger('AuthBoot')

const isDropRoute = (pathname: string) => pathname.replace(/\/+$/, '') === '/drop'

export function useAuthBoot(): void {
  const bootstrap = useAuthStore((state) => state.bootstrap)

  useEffect(() => {
    const initAuth = async () => {
      if (isDropRoute(window.location.pathname)) {
        useAuthStore.setState({ isBootstrapping: false })
        return
      }
      try {
        await bootstrap()

        const { user, accessToken, silentRefresh, logout } = useAuthStore.getState()
        const isGuest = user?.role === 'GUEST' || user?.id?.startsWith('guest_')
        if (user && !accessToken && !isGuest) {
          const success = await silentRefresh()
          if (!success) logout()
        }
      } catch (e) {
        logger.info('Bootstrap error (normal for guests):', e)
      }
    }
    void initAuth()
  }, [bootstrap])
}
