// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '../../i18n';
import enCommon from '../../../public/locales/en/common.json';
import ErrorBoundary from '../ErrorBoundary';

beforeAll(() => {
  i18n.addResourceBundle('en', 'common', enCommon, true, true);
  i18n.language = 'en';
});

function Boom(): never {
  throw new Error('boom from child');
}

describe('ErrorBoundary', () => {
  it('renders children while there is no error', () => {
    render(
      <ErrorBoundary>
        <div>safe content</div>
      </ErrorBoundary>,
    );

    expect(screen.getByText('safe content')).toBeInTheDocument();
  });

  it('catches render errors and shows the recovery screen', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByText('System Malfunction')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reboot System/i })).toBeInTheDocument();
    expect(consoleError).toHaveBeenCalledWith(
      'Error caught by boundary:',
      expect.stringContaining('boom from child'),
      '\nStack:',
      expect.anything(),
    );

    consoleError.mockRestore();
  });

  it('uses a custom fallback when provided', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <ErrorBoundary fallback={<div>custom fallback</div>}>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByText('custom fallback')).toBeInTheDocument();
    expect(screen.queryByText('System Malfunction')).toBeNull();
    consoleError.mockRestore();
  });
});
