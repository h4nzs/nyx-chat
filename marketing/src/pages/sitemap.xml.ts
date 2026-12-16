// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { APIRoute } from 'astro';

const BASE = 'https://nyx.example';
const LOCALES = ['en', 'id', 'es', 'pt-BR'];
const PAGES = ['', 'privacy', 'help', 'security', 'licensing', 'hall-of-fame'];

const pathFor = (locale: string, page: string) =>
  locale === 'en' ? (page ? `/${page}` : '/') : `/${locale}${page ? `/${page}` : ''}`;

export const GET: APIRoute = () => {
  const lastmod = new Date().toISOString();
  const urls = PAGES.flatMap((page) =>
    LOCALES.map((locale) => {
      const loc = new URL(pathFor(locale, page), BASE).href;
      const alternates = [
        ...LOCALES.map(
          (l) =>
            `<xhtml:link rel="alternate" hreflang="${l}" href="${new URL(pathFor(l, page), BASE).href}"/>`,
        ),
        `<xhtml:link rel="alternate" hreflang="x-default" href="${new URL(pathFor('en', page), BASE).href}"/>`,
      ].join('');
      return `<url><loc>${loc}</loc><lastmod>${lastmod}</lastmod>${alternates}</url>`;
    }),
  ).join('');

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls}</urlset>`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
  );
};
