// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import argon2, { HashOptions } from 'argon2'

// Argon2 params stay unchanged: each stored hash carries its own params.
const ARGON_CONFIG: HashOptions = {
  type: argon2.argon2id,
  memoryCost: 2 ** 15,
  timeCost: 3,
  parallelism: 1
}

export const hashPassword = async (password: string): Promise<string> => {
  return await argon2.hash(password, ARGON_CONFIG)
}

export const verifyPassword = async (password: string, hash: string): Promise<boolean> => {
  try {
    return await argon2.verify(hash, password)
  } catch (err) {
    console.error('Hash verification failed:', err)
    return false
  }
}
