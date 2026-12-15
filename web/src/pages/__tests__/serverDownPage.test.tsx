// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from '../../i18n';
import enCommon from '../../../public/locales/en/common.json';
import { ServerDownPage } from '../ServerDownPage';

beforeAll(() => {
  i18n.addResourceBundle('en', 'common', enCommon, true, true);
  i18n.language = 'en';
});

describe('ServerDownPage', () => {
  it('membuka dialog native dan meneruskan aksi Retry', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(<ServerDownPage onRetry={onRetry} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-label', 'NYX is temporarily unreachable');
    expect(dialog).not.toHaveAttribute('aria-modal');

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));

    unmount();
  });
});
