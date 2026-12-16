// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeEach } from 'vitest';
import { applyFieldState, syncFieldState } from '../formA11y';

function field(html: string): HTMLInputElement {
  document.body.innerHTML = html;
  return document.querySelector('input') as HTMLInputElement;
}

describe('formA11y', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('adds aria-invalid and references the error message when invalid', () => {
    const el = field('<input id="pw" aria-describedby="hint" data-error="pw-error" /><p id="hint">min 8</p><p id="pw-error">required</p>');
    applyFieldState(el, true);

    expect(el.getAttribute('aria-invalid')).toBe('true');
    expect(el.getAttribute('aria-describedby')).toBe('hint pw-error');
  });

  it('removes the error message reference and marks valid on recovery', () => {
    const el = field('<input id="pw" aria-describedby="hint" data-error="pw-error" /><p id="hint">min 8</p>');
    applyFieldState(el, true);
    applyFieldState(el, false);

    expect(el.getAttribute('aria-invalid')).toBe('false');
    expect(el.getAttribute('aria-describedby')).toBe('hint');
  });

  it('does not touch aria-invalid="true" not set by the script', () => {
    const el = field('<input id="pw" aria-invalid="true" />');
    syncFieldState(el);
    expect(el.getAttribute('aria-invalid')).toBe('true');
  });

  it('aligns a regular field to valid without leftover attributes', () => {
    const el = field('<input id="name" />');
    syncFieldState(el);
    expect(el.getAttribute('aria-invalid')).toBe('false');
    expect(el.hasAttribute('aria-describedby')).toBe(false);
  });
});
