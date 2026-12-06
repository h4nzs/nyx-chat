// Preferensi gerak OS dipakai CSS (`index.css`), framer-motion (`MotionConfig
// reducedMotion="user"`), dan scroll programatik di sini. Tanpa helper ini
// `behavior: 'smooth'` tetap berjalan walau user meminta reduced motion.

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** `behavior` untuk scrollIntoView/scrollTo/scrollToIndex. */
export function scrollBehavior(): 'auto' | 'smooth' {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}
