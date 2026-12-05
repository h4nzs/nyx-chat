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

export function readImageDimensions(url: string): Promise<ImageDimensions | null> {
  if (typeof Image === 'undefined' || !url) return Promise.resolve(null);

  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    const done = (dims: ImageDimensions | null) => {
      img.onload = null;
      img.onerror = null;
      resolve(dims);
    };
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
