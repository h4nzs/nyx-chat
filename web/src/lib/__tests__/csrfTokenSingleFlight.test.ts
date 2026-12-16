// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@utils/fingerprint', () => ({
  getPersistentInstallationId: vi.fn(async () => 'iid-test'),
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const fetchMock = vi.fn();

function okResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

async function loadApi() {
  vi.resetModules();
  return await import('../api');
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getCsrfToken single-flight', () => {
  it('parallel callers share ONE request (the cookie is not rotated repeatedly)', async () => {
    const { getCsrfToken } = await loadApi();

    let resolveFetch: ((res: Response) => void) | null = null;
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; })
    );

    const first = getCsrfToken();
    const second = getCsrfToken();
    const third = getCsrfToken();

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch!(okResponse({ csrfToken: 'token-A' }));

    expect(await Promise.all([first, second, third])).toEqual(['token-A', 'token-A', 'token-A']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the cache is reused once the token is filled (no new request)', async () => {
    const { getCsrfToken } = await loadApi();
    fetchMock.mockResolvedValue(okResponse({ csrfToken: 'token-B' }));

    await getCsrfToken();
    await getCsrfToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a failure does not store a dead promise — the next call tries again', async () => {
    const { getCsrfToken } = await loadApi();
    fetchMock.mockRejectedValueOnce(new Error('offline'));

    expect(await getCsrfToken()).toBe('');

    fetchMock.mockResolvedValue(okResponse({ csrfToken: 'token-C' }));
    expect(await getCsrfToken()).toBe('token-C');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('[AUDIT U-01] a mutation is not sent without a CSRF token', () => {
  it('stops early with CSRF_UNAVAILABLE and does not touch the target endpoint', async () => {
    const { api } = await loadApi();
    fetchMock.mockRejectedValue(new Error('offline'));

    const err: unknown = await api('/api/messages', { method: 'POST', body: '{}' }).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('CSRF_UNAVAILABLE');
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.every((u) => u.includes('/api/csrf-token'))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('anonymous callers (token in body) are not affected by the CSRF gate', async () => {
    const { api } = await loadApi();
    fetchMock.mockResolvedValue(okResponse({ ok: true }));

    await api('/api/groups/sync', { method: 'POST', body: '{}', anonymous: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/groups/sync');
  });
});
