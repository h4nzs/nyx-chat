// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';

import i18n from '../../i18n';
import enErrors from '../../../public/locales/en/errors.json';
import { ClientVersionRequiredPage } from '../ClientVersionRequiredPage';
import { useClientVersionGateStore } from '../../store/clientVersionGate';

beforeAll(() => {
  i18n.addResourceBundle('en', 'errors', enErrors, true, true);
  i18n.language = 'en';
});

beforeEach(() => {
  useClientVersionGateStore.getState().reset();
});

describe('ClientVersionRequiredPage', () => {
  it('tidak merender apa pun selagi server belum menolak versi', () => {
    const { container } = render(<ClientVersionRequiredPage />);
    expect(container).toBeEmptyDOMElement();
  });

  it('too-old: layar penuh, menyebut build & minimum, hanya bisa muat ulang', () => {
    useClientVersionGateStore.getState().report('too-old', {
      minimumVersion: '3.1.0',
      clientVersion: '2.4.0',
    });
    const onReload = vi.fn();

    render(<ClientVersionRequiredPage onReload={onReload} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).not.toHaveAttribute('aria-modal');
    expect(dialog).toHaveAttribute('aria-label', 'Update NYX to continue');
    expect(screen.getByText('Update NYX to continue')).toBeInTheDocument();
    expect(screen.getByText('2.4.0')).toBeInTheDocument();
    expect(screen.getByText('3.1.0')).toBeInTheDocument();

    expect(screen.queryByText('Continue without sending')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Reload NYX/i }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('version-required: menjelaskan bedanya dan boleh ditutup untuk lanjut membaca', () => {
    useClientVersionGateStore.getState().report('version-required', {
      minimumVersion: '3.2.0',
    });

    render(<ClientVersionRequiredPage onReload={vi.fn()} />);

    expect(screen.getByText("NYX can't verify this build")).toBeInTheDocument();
    expect(screen.getByText(__APP_VERSION__)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Continue without sending/i }));
    expect(useClientVersionGateStore.getState().dismissed).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('too-old tidak bisa ditutup meski tombol dismiss dipanggil', () => {
    useClientVersionGateStore.getState().report('too-old', { minimumVersion: '3.1.0' });
    useClientVersionGateStore.getState().dismiss();

    render(<ClientVersionRequiredPage onReload={vi.fn()} />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('kode 426 di luar kontrak tidak memunculkan layar', () => {
    useClientVersionGateStore.getState().report('version-required');
    render(<ClientVersionRequiredPage onReload={vi.fn()} />);
    expect(screen.getByText('the latest release')).toBeInTheDocument();
  });
});
