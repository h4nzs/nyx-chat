// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Allowlist of provider hosts only; no wildcard CDNs (SSRF).

export const PUSH_ENDPOINT_MAX_LENGTH = 2048;

export const PUSH_MAX_SUBSCRIPTIONS_PER_DEVICE = 3;

const PUSH_HOST_RULES: ReadonlyArray<{ exact?: string; suffix?: string }> = [
  { exact: 'fcm.googleapis.com' },
  { exact: 'updates.push.services.mozilla.com' },
  { suffix: '.push.services.mozilla.com' },
  { exact: 'web.push.apple.com' },
  { exact: 'push.apple.com' },
  { suffix: '.notify.windows.com' },
];

function hostAllowed(hostname: string): boolean {
  return PUSH_HOST_RULES.some((rule) => {
    if (rule.exact) return hostname === rule.exact;
    return rule.suffix ? hostname.endsWith(rule.suffix) : false;
  });
}

export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > PUSH_ENDPOINT_MAX_LENGTH) {
    return false;
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }

  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  // Only port 443: other ports reach internal TLS on the same public host.
  if (url.port && url.port !== '443') return false;

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) return false;

  return hostAllowed(hostname);
}
