// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * NYX "server down" Worker. Source: src/{fallback.html,worker.template.js}.
 * Build: node ops/cloudflare/worker/build.mjs (optional STATUS_URL). The build
 * recomputes the CSP hashes, so editing the HTML without a build breaks the page.
 * Deploy by hand into the `nyx-server-down` Worker editor on the Cloudflare
 * dashboard.
 *
 * Requests pass through to the origin. Only when the origin is unreachable
 * (fetch error, 502/503/504, 520-530) does it answer: an HTML fallback 503 for
 * navigation, else JSON 503 `server_unreachable` so the client can detect it.
 */
const FALLBACK_HTML = __HTML__;

const CSP = "default-src 'none'; style-src 'sha256-__STYLE_HASH__'; script-src 'sha256-__SCRIPT_HASH__'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const isCfOriginError = (s) => s >= 520 && s <= 530;
const isGatewayError = (s) => s === 502 || s === 503 || s === 504;

function isNavigation(request) {
  if (request.method !== 'GET') return false;
  const dest = request.headers.get('Sec-Fetch-Dest');
  if (dest) return dest === 'document';
  return (request.headers.get('Accept') || '').includes('text/html');
}

function fallbackResponse() {
  return new Response(FALLBACK_HTML, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '30',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function jsonDown() {
  return new Response(JSON.stringify({ error: 'server_unreachable' }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Retry-After': '30',
    },
  });
}

export default {
  async fetch(request) {
    let res;
    try {
      res = await fetch(request);
    } catch {
      return isNavigation(request) ? fallbackResponse() : jsonDown();
    }

    if (isCfOriginError(res.status)) {
      return isNavigation(request) ? fallbackResponse() : jsonDown();
    }
    // 502/503/504 from nginx while the upstream (Node) is down: patch navigations only.
    if (isGatewayError(res.status) && isNavigation(request)) {
      return fallbackResponse();
    }
    return res;
  },
};
