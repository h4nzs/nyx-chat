// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { captureSentAt } from '../messagePipeline';

describe('captureSentAt (B2)', () => {
  it('copies numeric sentAt to the target then removes the field from parsed', () => {
    const parsed: Record<string, unknown> = { text: 'halo', sentAt: 1728384000000 };
    const target: { sentAt?: number } = {};
    captureSentAt(parsed, target);
    expect(target.sentAt).toBe(1728384000000);
    expect('sentAt' in parsed).toBe(false);
  });

  it('menormalkan string numerik', () => {
    const target: { sentAt?: number } = {};
    captureSentAt({ sentAt: '1728384000000' }, target);
    expect(target.sentAt).toBe(1728384000000);
  });

  it('ignores an invalid value but still removes the field', () => {
    const parsed: Record<string, unknown> = { sentAt: 'abc' };
    const target: { sentAt?: number } = {};
    captureSentAt(parsed, target);
    expect(target.sentAt).toBeUndefined();
    expect('sentAt' in parsed).toBe(false);
  });

  it('safe for a payload without sentAt', () => {
    const target: { sentAt?: number } = {};
    captureSentAt({ text: 'x' }, target);
    expect(target.sentAt).toBeUndefined();
  });

  it('keeps text payload collapse working after the field is dropped', () => {
    const parsed: Record<string, unknown> = { text: 'halo', profileKey: 'k', sentAt: 1 };
    const target: { sentAt?: number } = {};
    delete parsed.profileKey;
    captureSentAt(parsed, target);
    const innerValue = parsed.text !== undefined ? String(parsed.text) : null;
    expect(innerValue).toBe('halo');
    expect(Object.keys(parsed).length).toBe(1);
    expect(target.sentAt).toBe(1);
  });
});
