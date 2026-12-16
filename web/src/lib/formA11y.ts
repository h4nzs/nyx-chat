// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


const FIELD_SELECTOR = 'input, select, textarea';

const flagged = new WeakSet<Element>();
let announcer: HTMLElement | null = null;

function matchesUserInvalid(el: Element): boolean {
  try {
    return el.matches(':user-invalid');
  } catch {
    return false;
  }
}

export function applyFieldState(el: Element, invalid: boolean): void {
  if (!el.matches(FIELD_SELECTOR)) return;

  const errorId = (el as HTMLElement).dataset?.error;
  const ids = (el.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (invalid && errorId) ids.push(errorId);

  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');

  el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
}

function ensureAnnouncer(doc: Document): HTMLElement {
  if (announcer?.isConnected) return announcer;
  const node = doc.createElement('div');
  node.setAttribute('aria-live', 'polite');
  node.setAttribute('aria-atomic', 'true');
  node.className = 'sr-only';
  doc.body.append(node);
  announcer = node;
  return node;
}

let announceTimer: ReturnType<typeof setTimeout> | undefined;

function announceError(doc: Document, el: Element): void {
  const errorId = (el as HTMLElement).dataset?.error;
  if (!errorId) return;
  const error = doc.getElementById(errorId);
  if (!error) return;

  const label = el.closest('label')?.textContent?.trim()
    ?? doc.querySelector(`label[for="${(el as HTMLElement).id}"]`)?.textContent?.trim();
  const message = error.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  if (!message) return;

  const region = ensureAnnouncer(doc);
  clearTimeout(announceTimer);
  region.textContent = '';
  announceTimer = setTimeout(() => {
    region.textContent = label ? `${label}: ${message}` : message;
  }, 500);
}

export function syncFieldState(el: Element, announce = false): void {
  if (!el.matches(FIELD_SELECTOR)) return;

  if (matchesUserInvalid(el)) {
    if (announce) announceError(el.ownerDocument, el);
    applyFieldState(el, true);
    flagged.add(el);
    return;
  }

  if (!flagged.has(el) && el.getAttribute('aria-invalid') === 'true') return;

  applyFieldState(el, false);
  flagged.delete(el);
}

export function installFormA11y(doc: Document = document): void {
  if (doc.documentElement.dataset.formA11y === '1') return;
  doc.documentElement.dataset.formA11y = '1';

  const onEvent = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    syncFieldState(target, event.type === 'blur' || event.type === 'change');
  };

  for (const type of ['focusin', 'input', 'change']) {
    doc.addEventListener(type, onEvent, true);
  }
  for (const type of ['blur', 'invalid']) {
    doc.addEventListener(type, onEvent, true);
  }
}
