// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { safeExternalUrl } from '../LinkPreviewCard';

describe('safeExternalUrl', () => {
  it('keeps http and https URLs', () => {
    expect(safeExternalUrl('https://example.com/article')).toBe('https://example.com/article');
    expect(safeExternalUrl('http://example.com')).toBe('http://example.com/');
  });

  it('rejects schemes that can execute code or data', () => {
    expect(safeExternalUrl(['javascript', 'alert(1)'].join(':'))).toBeNull();
    expect(safeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeExternalUrl('not a url')).toBeNull();
  });
});
