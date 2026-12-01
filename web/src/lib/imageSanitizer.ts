// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [PRIVACY 2026-12-01] Satu-satunya pintu sanitasi media sebelum enkripsi.
 *
 * `browser-image-compression` dulu punya early-return: file < 1 MB dan mode HD
 * diteruskan apa adanya, sehingga EXIF/GPS/XMP tetap ikut ke penerima. Fungsi
 * ini SELALU menggambar ulang gambar raster ke canvas (orientasi EXIF sudah
 * diterapkan browser saat drawImage) lalu meng-encode ulang tanpa metadata.
 *
 * GIF diperlakukan khusus: animasi tidak bisa dipertahankan lewat canvas, jadi
 * extension komentar/plain-text/XMP/ICC dibuang di level kontainer sementara
 * frame dan loop NETSCAPE tetap utuh.
 *
 * Kegagalan TIDAK boleh jatuh diam-diam ke file asli — pemanggil menerima
 * `MediaSanitizationError` dan wajib menampilkan error.
 */

export class MediaSanitizationError extends Error {
  readonly code: string;

  constructor(code: string, cause?: unknown) {
    super(code);
    this.name = 'MediaSanitizationError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export type MetadataWarning = 'video' | 'document';

export interface SanitizeImageOptions {
  /** Sisi terpanjang maksimum; gambar tetap di-re-encode walau lebih kecil. */
  maxWidthOrHeight?: number;
  /** Target ukuran byte. 0/undefined = tanpa target (hanya re-encode). */
  maxSizeMB?: number;
}

interface DecodedImage {
  width: number;
  height: number;
  drawTo(ctx: CanvasRenderingContext2D, width: number, height: number): void;
}

interface EncodingCanvas {
  ctx: CanvasRenderingContext2D;
  toBlob(type: string, quality?: number): Promise<Blob | null>;
}

/** Backend bisa diganti di tes; produksi memakai canvas/Image browser. */
export interface SanitizationBackend {
  decode(file: File): Promise<DecodedImage>;
  createCanvas(width: number, height: number): EncodingCanvas;
}

const browserBackend: SanitizationBackend = {
  async decode(file) {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.decoding = 'async';
      image.src = url;
      if (typeof image.decode === 'function') {
        await image.decode();
      } else {
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error('IMAGE_DECODE_FAILED'));
        });
      }
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      if (!width || !height) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
      return {
        width,
        height,
        drawTo(ctx, targetWidth, targetHeight) {
          ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
        },
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  },

  createCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('CANVAS_CONTEXT_UNAVAILABLE');
    return {
      ctx,
      toBlob: (type, quality) => new Promise((resolve) => {
        canvas.toBlob((blob) => resolve(blob), type, quality);
      }),
    };
  },
};

const LOSSY_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/webp']);

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
};

/** File picker/OS kadang memberi MIME kosong; ekstensi tetap dianggap gambar. */
export function isImageLike(file: File): boolean {
  return file.type.startsWith('image/') || Boolean(IMAGE_MIME_BY_EXTENSION[extensionOf(file.name)]);
}

function inputMimeFor(file: File): string | null {
  if (file.type.startsWith('image/')) return file.type;
  return IMAGE_MIME_BY_EXTENSION[extensionOf(file.name)] ?? null;
}

function outputTypeFor(inputType: string): string {
  if (inputType === 'image/png') return 'image/png';
  if (inputType === 'image/webp') return 'image/webp';
  if (inputType === 'image/svg+xml') return 'image/png';
  return 'image/jpeg';
}

function extensionFor(type: string): string {
  if (type === 'image/png') return 'png';
  if (type === 'image/webp') return 'webp';
  return 'jpg';
}

function withExtension(name: string, extension: string): string {
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.${extension}`;
}

function targetDimensions(width: number, height: number, maxDimension: number) {
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Re-encode satu gambar raster ke canvas. Selalu dipanggil untuk semua ukuran
 * (tidak ada early-return berdasarkan ukuran file).
 */
export async function sanitizeImage(
  file: File,
  options: SanitizeImageOptions = {},
  backend: SanitizationBackend = browserBackend,
): Promise<File> {
  const inputType = inputMimeFor(file);
  if (!inputType) throw new MediaSanitizationError('NOT_AN_IMAGE');
  if (inputType === 'image/gif') return sanitizeGif(file);

  const outputType = outputTypeFor(inputType);
  const maxDimension = Math.max(64, options.maxWidthOrHeight ?? 2048);
  const maxBytes = options.maxSizeMB ? Math.round(options.maxSizeMB * 1024 * 1024) : 0;
  const lossy = LOSSY_TYPES.has(outputType);

  const decoded = await backend.decode(file).catch((error: unknown) => {
    throw new MediaSanitizationError('IMAGE_DECODE_FAILED', error);
  });

  let { width, height } = targetDimensions(decoded.width, decoded.height, maxDimension);
  let quality = lossy ? 0.9 : undefined;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const canvas = backend.createCanvas(width, height);
    try {
      decoded.drawTo(canvas.ctx, width, height);
    } catch (error) {
      throw new MediaSanitizationError('IMAGE_DRAW_FAILED', error);
    }
    const blob = await canvas.toBlob(outputType, quality);
    if (!blob) throw new MediaSanitizationError('IMAGE_ENCODE_FAILED');

    if (!maxBytes || blob.size <= maxBytes || attempt === 4) {
      return new File([blob], withExtension(file.name, extensionFor(outputType)), {
        type: outputType,
        lastModified: Date.now(),
      });
    }

    if (lossy && attempt < 2) {
      quality = Math.max(0.5, (quality ?? 0.9) - 0.2);
    } else {
      width = Math.max(1, Math.round(width * 0.8));
      height = Math.max(1, Math.round(height * 0.8));
      quality = lossy ? 0.8 : undefined;
    }
  }

  throw new MediaSanitizationError('IMAGE_ENCODE_FAILED');
}

/**
 * Buang extension GIF yang bisa memuat metadata (comment, plain-text, XMP/ICC
 * application extension) tanpa menyentuh frame atau loop NETSCAPE.
 */
export function stripGifMetadata(file: File): Promise<File> {
  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 13 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) {
      throw new MediaSanitizationError('INVALID_GIF');
    }

    const out: number[] = [];
    const pushRange = (start: number, end: number) => {
      for (let i = start; i < end; i += 1) out.push(bytes[i]!);
    };
    // Header (6) + logical screen descriptor (7) + global color table.
    pushRange(0, 13);
    const globalPacked = bytes[10]!;
    const globalTableBytes = globalPacked & 0x80 ? 3 * (2 ** ((globalPacked & 0x07) + 1)) : 0;
    if (13 + globalTableBytes > bytes.length) throw new MediaSanitizationError('INVALID_GIF');
    pushRange(13, 13 + globalTableBytes);

    let offset = 13 + globalTableBytes;
    const skipSubBlocks = (start: number): number => {
      let cursor = start;
      while (cursor < bytes.length) {
        const size = bytes[cursor]!;
        cursor += 1;
        if (size === 0) return cursor;
        cursor += size;
      }
      throw new MediaSanitizationError('INVALID_GIF');
    };

    while (offset < bytes.length) {
      const marker = bytes[offset]!;
      if (marker === 0x3b) {
        out.push(marker);
        offset += 1;
        break;
      }

      if (marker === 0x21) {
        const blockStart = offset;
        const label = bytes[offset + 1];
        if (label === undefined) throw new MediaSanitizationError('INVALID_GIF');
        const next = skipSubBlocks(offset + 2);
        const keep =
          label === 0xf9 ||
          label === 0xff && isLoopApplicationExtension(bytes, offset + 2);
        if (keep) pushRange(blockStart, next);
        offset = next;
        continue;
      }

      if (marker === 0x2c) {
        const imageStart = offset;
        if (offset + 10 > bytes.length) throw new MediaSanitizationError('INVALID_GIF');
        const packed = bytes[offset + 9]!;
        let next = offset + 10;
        if (packed & 0x80) next += 3 * (2 ** ((packed & 0x07) + 1));
        // LZW minimum code size, lalu sub-block data gambar.
        next = skipSubBlocks(next + 1);
        pushRange(imageStart, next);
        offset = next;
        continue;
      }

      // Trailer hilang / data tak dikenal: jangan menebak, gagalkan eksplisit.
      throw new MediaSanitizationError('INVALID_GIF');
    }

    if (out[out.length - 1] !== 0x3b) throw new MediaSanitizationError('INVALID_GIF');
    const cleaned = new Uint8Array(out);
    return new File([cleaned], file.name, { type: 'image/gif', lastModified: Date.now() });
  });
}

function sanitizeGif(file: File): Promise<File> {
  return stripGifMetadata(file);
}

function isLoopApplicationExtension(bytes: Uint8Array, blockStart: number): boolean {
  if (bytes[blockStart] !== 11) return false;
  const identifier = String.fromCharCode(...bytes.subarray(blockStart + 1, blockStart + 12));
  return identifier === 'NETSCAPE2.0' || identifier === 'ANIMEXTS1.0';
}

const DOCUMENT_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf',
]);
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv']);

function extensionOf(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? '';
}

/** Media yang metadata kontainernya belum dibersihkan di klien. */
export function metadataWarningFor(file: File): MetadataWarning | null {
  const type = file.type.toLowerCase();
  if (type.startsWith('video/') || VIDEO_EXTENSIONS.has(extensionOf(file.name))) return 'video';
  if (isImageLike(file)) return null;
  if (type === 'application/pdf' || type.startsWith('application/vnd.openxmlformats') ||
      type.startsWith('application/vnd.ms-') || type.startsWith('application/vnd.oasis.opendocument') ||
      type === 'application/rtf' || DOCUMENT_EXTENSIONS.has(extensionOf(file.name))) {
    return 'document';
  }
  return null;
}
