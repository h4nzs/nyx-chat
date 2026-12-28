// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Spinner } from './Spinner'

export const LoadingScreen = () => (
  <div className="w-full h-dvh flex items-center justify-center bg-bg-main">
    <Spinner size="lg" />
  </div>
)
