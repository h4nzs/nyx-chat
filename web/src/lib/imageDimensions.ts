/**
 * Ukuran intrinsik gambar dari URL (blob:, data:, atau http).
 *
 * Dipakai untuk mengisi atribut `width`/`height` pada `<img>` sebelum gambar
 * tampil, sehingga browser sudah menyediakan ruang dengan rasio yang benar dan
 * tidak ada layout shift saat dekripsi/unduhan selesai.
 */
export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Batas tunggu dekode. Gambar yang menggantung tidak boleh menahan URL/status:
 * pemanggil tetap menampilkan gambar setelah batas ini dengan dimensi null.
 */
const DEFAULT_TIMEOUT_MS = 3000;

export function readImageDimensions(
  url: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ImageDimensions | null> {
  if (typeof Image === 'undefined' || !url) return Promise.resolve(null);

  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const done = (dims: ImageDimensions | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(dims);
    };

    timer = setTimeout(() => done(null), timeoutMs);
    img.onload = () => {
      done(
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? { width: img.naturalWidth, height: img.naturalHeight }
          : null,
      );
    };
    img.onerror = () => done(null);
    img.src = url;
  });
}
