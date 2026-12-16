// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  isImageLike: vi.fn((file: File) => file.type.startsWith('image/') || /\.(jpe?g|png|gif|webp|avif|bmp|svg|heic|heif)$/i.test(file.name)),
  sanitizeImage: vi.fn(async (file: File) => new File([new Uint8Array(10)], file.name, { type: file.type || 'image/jpeg' })),
  metadataWarningFor: vi.fn((file: File) => {
    if (file.type.startsWith('video/')) return 'video';
    if (file.type === 'application/pdf') return 'document';
    return null;
  }),
}));
const { sanitizeImage, metadataWarningFor } = mocks;

vi.mock('../imageSanitizer', () => mocks);

import { prepareMediaForUpload } from '../mediaUpload';

function file(name: string, type: string, size = 100): File {
  return new File([new Uint8Array(size)], name, { type });
}

describe('prepareMediaForUpload', () => {
  beforeEach(() => {
    sanitizeImage.mockClear();
    metadataWarningFor.mockClear();
  });

  it('sanitizes a tiny message image with standard limits', async () => {
    const tiny = file('tiny.jpg', 'image/jpeg', 200);
    const result = await prepareMediaForUpload(tiny, { profile: 'attachment' });

    expect(result.warning).toBeNull();
    expect(sanitizeImage).toHaveBeenCalledWith(tiny, { maxWidthOrHeight: 1920, maxSizeMB: 1 });
  });

  it('sanitizes HD images and uses the HD caps', async () => {
    const hd = file('hd.jpg', 'image/jpeg', 2_000_000);
    await prepareMediaForUpload(hd, { profile: 'attachment', isHD: true });

    expect(sanitizeImage).toHaveBeenCalledWith(hd, { maxWidthOrHeight: 4000, maxSizeMB: 10 });
  });

  it('sanitizes story images with the story profile', async () => {
    const img = file('story.jpg', 'image/jpeg');
    await prepareMediaForUpload(img, { profile: 'story' });

    expect(sanitizeImage).toHaveBeenCalledWith(img, { maxWidthOrHeight: 2048, maxSizeMB: 2 });
  });

  it('sanitizes burner images with the burner profile', async () => {
    const img = file('burner.jpg', 'image/jpeg');
    await prepareMediaForUpload(img, { profile: 'burner' });

    expect(sanitizeImage).toHaveBeenCalledWith(img, { maxWidthOrHeight: 1920, maxSizeMB: 1 });
  });

  it('still sanitizes a JPEG whose MIME type is missing', async () => {
    const noMime = file('camera.jpg', '');
    await prepareMediaForUpload(noMime, { profile: 'attachment' });

    expect(sanitizeImage).toHaveBeenCalledWith(noMime, { maxWidthOrHeight: 1920, maxSizeMB: 1 });
  });

  it('passes video through but reports a metadata warning', async () => {
    const video = file('clip.mp4', 'video/mp4', 5000);
    const result = await prepareMediaForUpload(video, { profile: 'burner' });

    expect(result.file).toBe(video);
    expect(result.warning).toBe('video');
    expect(sanitizeImage).not.toHaveBeenCalled();
  });

  it('passes PDF through but reports a metadata warning', async () => {
    const pdf = file('cv.pdf', 'application/pdf', 5000);
    const result = await prepareMediaForUpload(pdf, { profile: 'story' });

    expect(result.file).toBe(pdf);
    expect(result.warning).toBe('document');
  });
});
