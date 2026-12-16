// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { api } from "./api";

interface PresignedResponse {
  uploadUrl: string;
  key: string;
  publicUrl: string;
}

export async function uploadToR2(
  file: File | Blob, 
  folder: 'avatars' | 'attachments' | 'groups',
  onProgress?: (percent: number) => void
): Promise<string> {
  
  let presignedResponse: PresignedResponse;
  try {
    presignedResponse = await api<PresignedResponse>('/api/uploads/presigned', {
      method: 'POST',
      body: JSON.stringify({
        fileType: 'application/octet-stream',
        folder,
        fileSize: file.size
      })
    });
  } catch (error: unknown) {
    if ((error instanceof Error ? error.message : 'Unknown error') && (error instanceof Error ? error.message : 'Unknown error').includes('File too large')) {
      throw new Error((error instanceof Error ? error.message : 'Unknown error'));
    }
    throw error;
  }

  const { uploadUrl, publicUrl } = presignedResponse;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        const percent = Math.round((event.loaded / event.total) * 100);
        onProgress(percent);
      }
    };

    xhr.onload = () => {
      if (xhr.status === 200) {
        resolve(publicUrl);
      } else {
        reject(new Error(`Upload failed: ${xhr.statusText}`));
      }
    };

    xhr.onerror = () => reject(new Error('Network error during upload'));
    
    xhr.send(file);
  });
}