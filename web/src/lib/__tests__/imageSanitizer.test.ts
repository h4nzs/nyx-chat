import { describe, it, expect, vi } from 'vitest';
import {
  MediaSanitizationError,
  metadataWarningFor,
  sanitizeImage,
  stripGifMetadata,
  type SanitizationBackend,
} from '../imageSanitizer';

function fakeBackend(options: {
  width?: number;
  height?: number;
  blobSize?: number;
  nullBlob?: boolean;
  decodeError?: boolean;
} = {}) {
  const encode = vi.fn(async (type: string) => {
    if (options.nullBlob) return null;
    return new Blob([new Uint8Array(options.blobSize ?? 256)], { type });
  });
  const drawTo = vi.fn();
  const backend: SanitizationBackend = {
    decode: vi.fn(async () => {
      if (options.decodeError) throw new Error('bad image');
      return { width: options.width ?? 320, height: options.height ?? 240, drawTo };
    }),
    createCanvas: vi.fn(() => ({ ctx: {} as CanvasRenderingContext2D, toBlob: encode })),
  };
  return { backend, encode, drawTo };
}

function jpeg(name = 'photo.jpg', size = 300): File {
  return new File([new Uint8Array(size)], name, { type: 'image/jpeg' });
}

describe('sanitizeImage', () => {
  it('re-encodes even a tiny image (no size-based bypass)', async () => {
    const { backend, encode } = fakeBackend({ width: 64, height: 64 });

    const result = await sanitizeImage(jpeg('tiny.jpg', 50), { maxSizeMB: 1 }, backend);

    expect(encode).toHaveBeenCalledTimes(1);
    expect(result.name).toBe('tiny.jpg');
    expect(result.type).toBe('image/jpeg');
  });

  it('applies the HD dimension cap and re-encodes small files too', async () => {
    const { backend, drawTo } = fakeBackend({ width: 6000, height: 3000 });

    await sanitizeImage(jpeg('hd.jpg', 100), { maxWidthOrHeight: 4000, maxSizeMB: 10 }, backend);

    expect(drawTo).toHaveBeenCalledWith(expect.anything(), 4000, 2000);
  });

  it('keeps PNG as PNG and resizes oversized images', async () => {
    const { backend, drawTo } = fakeBackend({ width: 5000, height: 2500 });
    const png = new File([new Uint8Array(20)], 'shot.png', { type: 'image/png' });

    const result = await sanitizeImage(png, { maxWidthOrHeight: 1920 }, backend);

    expect(drawTo).toHaveBeenCalledWith(expect.anything(), 1920, 960);
    expect(result.type).toBe('image/png');
  });

  it('throws instead of silently returning the original when encoding fails', async () => {
    const { backend } = fakeBackend({ nullBlob: true });

    await expect(sanitizeImage(jpeg(), {}, backend)).rejects.toBeInstanceOf(MediaSanitizationError);
  });

  it('throws instead of silently returning the original when decoding fails', async () => {
    const { backend } = fakeBackend({ decodeError: true });

    await expect(sanitizeImage(jpeg(), {}, backend)).rejects.toMatchObject({
      name: 'MediaSanitizationError',
      code: 'IMAGE_DECODE_FAILED',
    });
  });

  it('rejects non-image input', async () => {
    const pdf = new File(['%PDF'], 'doc.pdf', { type: 'application/pdf' });
    await expect(sanitizeImage(pdf)).rejects.toMatchObject({ code: 'NOT_AN_IMAGE' });
  });

  it('treats a .jpg with a missing MIME type as an image', async () => {
    const { backend, encode } = fakeBackend({ width: 10, height: 10 });
    const noMime = new File([new Uint8Array(30)], 'camera.jpg', { type: '' });

    const result = await sanitizeImage(noMime, {}, backend);

    expect(encode).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('image/jpeg');
  });
});

function buildGif(): Uint8Array<ArrayBuffer> {
  const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, // logical screen descriptor
    // Comment extension: "HELLO"
    0x21, 0xfe, 0x05, ...ascii('HELLO'), 0x00,
    // XMP application extension: "XMP DataXMP" + "GPS"
    0x21, 0xff, 0x0b, ...ascii('XMP DataXMP'), 0x03, ...ascii('GPS'), 0x00,
    // NETSCAPE loop extension must survive
    0x21, 0xff, 0x0b, ...ascii('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00,
    // Graphic control extension
    0x21, 0xf9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00,
    // Image descriptor (1x1, no local color table)
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    // LZW min code size + one data sub-block
    0x02, 0x01, 0x00, 0x00,
    0x3b, // trailer
  ]);
}

describe('stripGifMetadata', () => {
  it('removes comment/XMP blocks but keeps animation and NETSCAPE loop', async () => {
    const gif = new File([buildGif()], 'anim.gif', { type: 'image/gif' });

    const cleaned = await stripGifMetadata(gif);
    const bytes = new Uint8Array(await cleaned.arrayBuffer());
    const text = String.fromCharCode(...bytes);

    expect(text).not.toContain('HELLO');
    expect(text).not.toContain('GPS');
    expect(text).not.toContain('XMP DataXMP');
    expect(text).toContain('NETSCAPE2.0');
    expect(bytes[0]).toBe(0x47);
    expect(bytes[bytes.length - 1]).toBe(0x3b);
  });

  it('rejects truncated GIF data', async () => {
    const gif = new File([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])], 'bad.gif', {
      type: 'image/gif',
    });
    await expect(stripGifMetadata(gif)).rejects.toMatchObject({ code: 'INVALID_GIF' });
  });
});

describe('metadataWarningFor', () => {
  it('flags video and documents, and leaves plain images alone', () => {
    expect(metadataWarningFor(new File(['x'], 'clip.mp4', { type: 'video/mp4' }))).toBe('video');
    expect(metadataWarningFor(new File(['x'], 'clip.webm', { type: 'video/webm' }))).toBe('video');
    expect(metadataWarningFor(new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }))).toBe('document');
    expect(metadataWarningFor(new File(['x'], 'notes.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }))).toBe('document');
    expect(metadataWarningFor(jpeg())).toBeNull();
    expect(metadataWarningFor(new File(['x'], 'photo.jpg', { type: '' }))).toBeNull();
    expect(metadataWarningFor(new File(['hello'], 'notes.txt', { type: 'text/plain' }))).toBeNull();
  });
});
