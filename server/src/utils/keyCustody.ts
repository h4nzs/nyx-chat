// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Not an HSM: the keyring lives in process memory and host root can read it.

import { readFileSync, statSync } from 'node:fs'

export type KeyCustodyProvider = 'env' | 'file' | 'none'

export interface CustodySecret {
  material: string | null
  provider: KeyCustodyProvider
  source: string | null
}

export interface CustodyOptions {
  envVar: string
  fileVar: string
}

const warnedLoosePermissions = new Set<string>()

function warnLoosePermissions (path: string): void {
  if (warnedLoosePermissions.has(path)) return
  try {
    const mode = statSync(path).mode & 0o777
    if ((mode & 0o077) !== 0) {
      warnedLoosePermissions.add(path)
      console.warn(
        `[keyCustody] ${path} dapat dibaca grup/lainnya (mode ${mode.toString(8)}). ` +
          'Untuk kunci at-rest, gunakan 0400/0600 (systemd-creds sudah begitu).'
      )
    }
  } catch {
  }
}

export function readCustodySecret (opts: CustodyOptions): CustodySecret {
  const fromEnv = (process.env[opts.envVar] ?? '').trim()
  if (fromEnv) return { material: fromEnv, provider: 'env', source: opts.envVar }

  const path = (process.env[opts.fileVar] ?? '').trim()
  if (!path) return { material: null, provider: 'none', source: null }

  try {
    const material = readFileSync(path, 'utf8').trim()
    if (!material) return { material: null, provider: 'none', source: null }
    warnLoosePermissions(path)
    return { material, provider: 'file', source: path }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'UNKNOWN'
    console.warn(`[keyCustody] ${opts.fileVar}=${path} tidak bisa dibaca: ${reason}`)
    return { material: null, provider: 'none', source: null }
  }
}

// Status reports presence and source, never the secret value.
export function custodyStatus (opts: CustodyOptions): {
  provider: KeyCustodyProvider
  configured: boolean
  source: string | null
} {
  const read = readCustodySecret(opts)
  return { provider: read.provider, configured: read.material !== null, source: read.source }
}
