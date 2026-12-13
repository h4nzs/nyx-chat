// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

const BUILTIN_ORIGINS = [
  'https://nyx-app.my.id',
  'https://www.nyx-app.my.id',
  'https://api.nyx-app.my.id',
  'https://app.nyx-app.my.id',
  'https://rt.nyx-app.my.id',
  'https://storage.nyx-app.my.id',
];

const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'http://nyx-app.my.id',
  'http://www.nyx-app.my.id',
  'http://app.nyx-app.my.id',
  'http://api.nyx-app.my.id',
  'http://rt.nyx-app.my.id',
  'http://storage.nyx-app.my.id',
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
