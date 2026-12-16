// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
      const { children, initial, animate, exit, ...rest } = props;
      void initial; void animate; void exit;
      return React.createElement('div', rest as React.HTMLAttributes<HTMLDivElement>, children);
    },
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}));

const scannerCalls: {
  onDecoded: ((text: string) => Promise<void>) | null;
  stop: Mock;
} = { onDecoded: null, stop: vi.fn() };

vi.mock('html5-qrcode', () => {
  class Html5Qrcode {
    isScanning = false;
    constructor(_elementId: string) {}
    start(
      _camera: unknown,
      _config: unknown,
      onDecoded: (text: string) => Promise<void>,
      _onFailure: () => void
    ) {
      scannerCalls.onDecoded = onDecoded;
      return Promise.resolve();
    }
    stop() {
      scannerCalls.stop();
      return Promise.resolve();
    }
    clear() {}
  }
  return { Html5Qrcode };
});

import ScanQRModal from '../ScanQRModal';

const HASH_43 = 'A'.repeat(43);
const HASH_64 = 'ab'.repeat(32);

function renderScanner() {
  const onScanSuccess = vi.fn();
  render(<ScanQRModal onClose={() => {}} onScanSuccess={onScanSuccess} />);
  return onScanSuccess;
}

async function decodedCallback() {
  await waitFor(() => expect(scannerCalls.onDecoded).toBeTruthy(), { timeout: 3000 });
  return scannerCalls.onDecoded!;
}

beforeEach(() => {
  vi.clearAllMocks();
  scannerCalls.onDecoded = null;
});

describe('ScanQRModal', () => {
  it('short-link QR `/u/<hashId>` → forwards only hashId and stops the camera', async () => {
    const onScanSuccess = renderScanner();
    const onDecoded = await decodedCallback();

    await onDecoded(`https://nyx.example/u/${HASH_43}`);

    await waitFor(() => expect(onScanSuccess).toHaveBeenCalledWith(`?u=${HASH_43}`));
    expect(scannerCalls.stop).toHaveBeenCalledTimes(1);
  });

  it('64-hex blind-index QR (server echo) is also accepted', async () => {
    const onScanSuccess = renderScanner();
    const onDecoded = await decodedCallback();

    await onDecoded(`https://app.nyx.example/u/${HASH_64}`);

    await waitFor(() => expect(onScanSuccess).toHaveBeenCalledWith(`?u=${HASH_64}`));
  });

  it('legacy QR `/connect?u=…&i=…&p=…` passed through unchanged', async () => {
    const onScanSuccess = renderScanner();
    const onDecoded = await decodedCallback();

    const legacy = `https://nyx.example/connect?u=${HASH_43}&i=user-1&p=blob`;
    await onDecoded(legacy);

    await waitFor(() => expect(onScanSuccess).toHaveBeenCalledWith(`?u=${HASH_43}&i=user-1&p=blob`));
  });

  it('non-NYX QRs / invalid hash segments are ignored without stopping the scan', async () => {
    const onScanSuccess = renderScanner();
    const onDecoded = await decodedCallback();

    await onDecoded('https://example.com/');
    await onDecoded('plain text, not a url');
    await onDecoded('https://nyx.example/u/broken');

    expect(onScanSuccess).not.toHaveBeenCalled();
    expect(scannerCalls.stop).not.toHaveBeenCalled();
  });
});
