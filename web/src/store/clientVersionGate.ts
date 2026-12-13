// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { create } from 'zustand';

export type ClientVersionRejectionKind = 'too-old' | 'version-required';

export interface ClientVersionRejection {
  kind: ClientVersionRejectionKind;
  minimumVersion?: string | undefined;
  clientVersion?: string | undefined;
}

export interface ClientVersionMeta {
  minimumVersion?: string | undefined;
  clientVersion?: string | undefined;
}

interface ClientVersionGateState {
  rejection: ClientVersionRejection | null;
  dismissed: boolean;
  report: (kind: ClientVersionRejectionKind, meta?: ClientVersionMeta) => void;
  dismiss: () => void;
  reset: () => void;
}

const SEVERITY: Record<ClientVersionRejectionKind, number> = {
  'too-old': 2,
  'version-required': 1,
};

export const useClientVersionGateStore = create<ClientVersionGateState>((set) => ({
  rejection: null,
  dismissed: false,

  report: (kind, meta = {}) =>
    set((state) => {
      const current = state.rejection;
      if (current && SEVERITY[current.kind] > SEVERITY[kind]) return state;

      const sameKind = current?.kind === kind;
      return {
        rejection: {
          kind,
          minimumVersion: meta.minimumVersion ?? current?.minimumVersion,
          clientVersion: meta.clientVersion ?? current?.clientVersion,
        },
        dismissed: sameKind ? state.dismissed : false,
      };
    }),

  dismiss: () =>
    set((state) =>
      state.rejection?.kind === 'version-required' ? { dismissed: true } : state
    ),

  reset: () => set({ rejection: null, dismissed: false }),
}));

export function reportClientVersionRejection(details: unknown): boolean {
  if (typeof details !== 'object' || details === null) return false;

  const body = details as {
    error?: unknown;
    minimumVersion?: unknown;
    clientVersion?: unknown;
  };
  const kind: ClientVersionRejectionKind | null =
    body.error === 'CLIENT_TOO_OLD'
      ? 'too-old'
      : body.error === 'CLIENT_VERSION_REQUIRED'
        ? 'version-required'
        : null;
  if (!kind) return false;

  useClientVersionGateStore.getState().report(kind, {
    minimumVersion: typeof body.minimumVersion === 'string' ? body.minimumVersion : undefined,
    clientVersion: typeof body.clientVersion === 'string' ? body.clientVersion : undefined,
  });
  return true;
}
