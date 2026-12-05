import i18n from '../i18n';

// Formatter Intl dibuat sekali per locale: membuatnya di dalam render
// memaksa mesin mem-parse locale/opsi setiap kali (biaya INP di daftar chat).
const clockFormatters = new Map<string, Intl.DateTimeFormat>();
const monthDayFormatters = new Map<string, Intl.DateTimeFormat>();
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

const currentLocale = (): string => i18n.language || 'en';

const clockFormatter = (locale: string): Intl.DateTimeFormat => {
  let fmt = clockFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
    clockFormatters.set(locale, fmt);
  }
  return fmt;
};

const monthDayFormatter = (locale: string): Intl.DateTimeFormat => {
  let fmt = monthDayFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    monthDayFormatters.set(locale, fmt);
  }
  return fmt;
};

const dateFormatter = (locale: string): Intl.DateTimeFormat => {
  let fmt = dateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'numeric', day: 'numeric' });
    dateFormatters.set(locale, fmt);
  }
  return fmt;
};

/** Jam:menit mengikuti bahasa aplikasi (bukan locale browser). */
export function formatClock(date: Date, locale: string = currentLocale()): string {
  return clockFormatter(locale).format(date);
}

/** Tanggal singkat (mis. "15 Agu") mengikuti bahasa aplikasi. */
export function formatMonthDay(date: Date, locale: string = currentLocale()): string {
  return monthDayFormatter(locale).format(date);
}

export function formatTime(dateString: string): string {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return formatClock(date);
}

export function formatDate(dateString: string): string {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return dateFormatter(currentLocale()).format(date);
}
