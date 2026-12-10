/**
 * [docs/44 §44.16.2 rule 6] Bearer secrets that must never reach a log line.
 * Header names are lower-case because Node normalises incoming headers.
 */
export const SENSITIVE_HEADER_NAMES = [
  'x-nyx-conversation-token',
  'x-nyx-token-proof',
  'x-nyx-token-time',
  'x-nyx-token-epoch',
  'authorization',
  'cookie',
  'x-delete-token',
  'x-admin-token',
  'x-group-token',
] as const;

/** Redact sensitive header values while keeping the names visible for debugging. */
export function redactHeaders (
  headers: Record<string, unknown>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if ((SENSITIVE_HEADER_NAMES as readonly string[]).includes(lower)) {
      result[lower] = '[REDACTED]';
    } else if (typeof value === 'string') {
      result[lower] = sanitizeForLog(value);
    }
  }
  return result;
}

// Helper to sanitize potentially user-controlled values before logging them to prevent Log Injection
export function sanitizeForLog (value: unknown): string {
  if (value === null || value === undefined) return '';
  // Karakter kontrol memang target sanitasi (log injection: CR/LF + escape ANSI
  // 0x7F–0x9F); ini penggunaan yang disengaja, bukan regex yang keliru.
  // Direktif WAJIB ada dan harus persis di atas baris kode: sebelumnya ada dua
  // direktif (satu `oxlint-`, satu `eslint-`) yang saling menutupi — yang
  // menghadap komentar tidak menahan apa pun, dan `no-control-regex` bisa
  // muncul kembali sebagai error saat yang benar dihapus.
  // oxlint-disable-next-line no-control-regex
  return String(value).replace(/[\r\n]/g, '').replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}
