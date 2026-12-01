import { useEffect, useState } from 'react';
import { resolveAvatarObjectUrl } from '@lib/encryptedAvatar';

/**
 * Avatar grup tersimpan sebagai ciphertext + kunci di metadata grup. Hook ini
 * mendekripsi ke object URL; kegagalan berarti DefaultAvatar (tidak pernah
 * menampilkan ciphertext sebagai <img>).
 */
export function useDecryptedAvatar(
  url: string | null | undefined,
  key: string | null | undefined,
  type?: string | null,
): string | undefined {
  const [resolved, setResolved] = useState<string | undefined>(() =>
    url && !key ? url : undefined,
  );

  useEffect(() => {
    if (!url) {
      setResolved(undefined);
      return;
    }
    if (!key) {
      setResolved(url);
      return;
    }

    let active = true;
    const pending = resolveAvatarObjectUrl(url, key, type);
    if (!pending) {
      setResolved(undefined);
      return;
    }
    pending
      .then((objectUrl) => {
        if (active) setResolved(objectUrl);
      })
      .catch((error: unknown) => {
        console.warn('[Avatar] Failed to decrypt group avatar', error);
        if (active) setResolved(undefined);
      });

    return () => { active = false; };
  }, [url, key, type]);

  return resolved;
}
