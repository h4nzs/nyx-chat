// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import React from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import enChat from '../../../public/locales/en/chat.json'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

import MessageRequestBanner from '../MessageRequestBanner'

beforeAll(() => {
  expect(enChat.banners.message_request).toBeTruthy()
  expect(enChat.banners.message_request_accept).toBeTruthy()
  expect(enChat.banners.message_request_decline).toBeTruthy()
})

afterEach(() => cleanup())

describe('MessageRequestBanner', () => {
  it('shows the request and calls accept', () => {
    let accepted = 0
    let declined = 0
    render(
      <MessageRequestBanner
        onAccept={() => {
          accepted += 1
        }}
        onDecline={() => {
          declined += 1
        }}
      />
    )

    expect(screen.getByText('banners.message_request')).toBeTruthy()
    fireEvent.click(screen.getByText('banners.message_request_accept'))
    expect(accepted).toBe(1)
    expect(declined).toBe(0)
  })

  it('calls decline without accepting', () => {
    let accepted = 0
    let declined = 0
    render(
      <MessageRequestBanner
        onAccept={() => {
          accepted += 1
        }}
        onDecline={() => {
          declined += 1
        }}
      />
    )

    fireEvent.click(screen.getByText('banners.message_request_decline'))
    expect(declined).toBe(1)
    expect(accepted).toBe(0)
  })
})
