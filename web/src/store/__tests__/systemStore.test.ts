// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return { ...actual, api: (...a: unknown[]) => apiMock(...a) };
});

import { ApiError } from '../../lib/api';
import { useSystemStore } from '../systemStore';

const OK = { maintenance: false, banner: { active: false, message: '', type: 'info' } };

beforeEach(() => {
  vi.useFakeTimers();
  apiMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useSystemStore.setState({ maintenance: false, serverUnreachable: false });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const run = async () => {
  const p = useSystemStore.getState().checkStatus();
  await vi.advanceTimersByTimeAsync(3000);
  await p;
};

describe('checkStatus', () => {
  it('success → serverUnreachable=false & copies maintenance', async () => {
    apiMock.mockResolvedValue({ ...OK, maintenance: true });
    await run();
    expect(useSystemStore.getState()).toMatchObject({ serverUnreachable: false, maintenance: true });
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock.mock.calls[0]?.[1]).toMatchObject({ timeoutMs: 8000 });
  });

  it('fails 2x in a row (503) → serverUnreachable=true', async () => {
    apiMock.mockRejectedValue(new ApiError(503, 'server_unreachable'));
    await run();
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(useSystemStore.getState().serverUnreachable).toBe(true);
  });

  it('single blip (fail then success) → does NOT cover the screen', async () => {
    apiMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(OK);
    await run();
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(useSystemStore.getState().serverUnreachable).toBe(false);
  });

  it('recovers → serverUnreachable is false again', async () => {
    useSystemStore.setState({ serverUnreachable: true });
    apiMock.mockResolvedValue(OK);
    await run();
    expect(useSystemStore.getState().serverUnreachable).toBe(false);
  });

  it('app errors (500/401) are not server-down & not retried', async () => {
    apiMock.mockRejectedValue(new ApiError(500, 'oops'));
    await run();
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(useSystemStore.getState().serverUnreachable).toBe(false);
  });

  it('device offline → no request & does not cover the screen', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    apiMock.mockRejectedValue(new TypeError('Failed to fetch'));
    useSystemStore.setState({ serverUnreachable: true });
    await run();
    expect(apiMock).not.toHaveBeenCalled();
    expect(useSystemStore.getState().serverUnreachable).toBe(false);
  });

  it('single-flight: parallel calls share one request', async () => {
    apiMock.mockResolvedValue(OK);
    const a = useSystemStore.getState().checkStatus();
    const b = useSystemStore.getState().checkStatus();
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all([a, b]);
    expect(apiMock).toHaveBeenCalledTimes(1);
  });
});
