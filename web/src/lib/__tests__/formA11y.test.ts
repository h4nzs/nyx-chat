import { describe, it, expect, beforeEach } from 'vitest';
import { applyFieldState, syncFieldState } from '../formA11y';

function field(html: string): HTMLInputElement {
  document.body.innerHTML = html;
  return document.querySelector('input') as HTMLInputElement;
}

describe('formA11y', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('menambahkan aria-invalid dan merujuk pesan error saat invalid', () => {
    const el = field('<input id="pw" aria-describedby="hint" data-error="pw-error" /><p id="hint">min 8</p><p id="pw-error">wajib</p>');
    applyFieldState(el, true);

    expect(el.getAttribute('aria-invalid')).toBe('true');
    // Id lama dipertahankan, id error ditambahkan.
    expect(el.getAttribute('aria-describedby')).toBe('hint pw-error');
  });

  it('melepas rujukan pesan error dan menandai valid saat pulih', () => {
    const el = field('<input id="pw" aria-describedby="hint" data-error="pw-error" /><p id="hint">min 8</p>');
    applyFieldState(el, true);
    applyFieldState(el, false);

    expect(el.getAttribute('aria-invalid')).toBe('false');
    expect(el.getAttribute('aria-describedby')).toBe('hint');
  });

  it('tidak menyentuh aria-invalid="true" yang bukan berasal dari skrip', () => {
    // jsdom belum mengenal :user-invalid → matchesUserInvalid() false.
    const el = field('<input id="pw" aria-invalid="true" />');
    syncFieldState(el);
    expect(el.getAttribute('aria-invalid')).toBe('true');
  });

  it('menyelaraskan field biasa menjadi valid tanpa sisa atribut', () => {
    const el = field('<input id="name" />');
    syncFieldState(el);
    expect(el.getAttribute('aria-invalid')).toBe('false');
    expect(el.hasAttribute('aria-describedby')).toBe(false);
  });
});
