// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

const BUILTIN_ORIGINS = [
  'https://nyx.example',
  'https://www.nyx.example',
  'https://api.nyx.example',
  'https://app.nyx.example',
  'https://rt.nyx.example',
  'https://storage.nyx.example',
];

const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'http://nyx.example',
  'http://www.nyx.example',
  'http://app.nyx.example',
  'http://api.nyx.example',
  'http://rt.nyx.example',
  'http://storage.nyx.example',
];

export function escapeRegExp (value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WILDCARD_ORIGIN_PATTERN =
  /^(https?):\/\/\*\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?$/i;

export function wildcardOriginPattern (allowedOrigin: string): RegExp | null {
  const match = WILDCARD_ORIGIN_PATTERN.exec(allowedOrigin.trim());
  if (!match) return null;
  const [, scheme, domain, port] = match;
  const portPart = port ? `:${port}` : '';
  return new RegExp(
    `^${escapeRegExp(scheme!)}://[A-Za-z0-9.-]+\\.${escapeRegExp(domain!)}${portPart}$`,
    'i',
  );
}

export interface OriginAllowlistOptions {
  corsOrigin: string[] | string;
  isProd: boolean;
}

export function isAllowedOrigin (origin: string, opts: OriginAllowlistOptions): boolean {
  if (!origin) return true;

  const baseOrigins = Array.isArray(opts.corsOrigin) ? opts.corsOrigin : [opts.corsOrigin];
  const allowedOrigins = [
    ...baseOrigins,
    ...BUILTIN_ORIGINS,
    ...(opts.isProd ? [] : DEV_ORIGINS),
  ];

  return allowedOrigins.some((allowedOrigin) => {
    if (!allowedOrigin) return false;
    if (allowedOrigin.includes('*')) {
      const pattern = wildcardOriginPattern(allowedOrigin);
      return pattern ? pattern.test(origin) : false;
    }
    return allowedOrigin === origin;
  });
}
