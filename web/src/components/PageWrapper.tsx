// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { motion } from 'framer-motion'

export const PageWrapper = ({
  children,
  noScroll = false
}: {
  children: React.ReactNode
  noScroll?: boolean
}) => (
  <motion.div
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    exit={{ opacity: 0 }}
    transition={{ duration: 0.3 }}
    className={noScroll ? 'h-full w-full overflow-hidden' : 'h-full w-full overflow-y-auto'}
  >
    {children}
  </motion.div>
)
