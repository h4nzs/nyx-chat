// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface ReadinessCheck {
  name: string;
  run: () => Promise<unknown>;
}

export interface ReadinessResult {
  ok: boolean;
  // Failed check names are for server logs; never send them publicly.
  failed: string[];
}

export async function checkReadiness(
  checks: ReadinessCheck[],
  timeoutMs = 2000,
): Promise<ReadinessResult> {
  const failed: string[] = [];
  await Promise.all(
    checks.map(async (check) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          check.run(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
          }),
        ]);
      } catch {
        failed.push(check.name);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }),
  );
  return { ok: failed.length === 0, failed: failed.sort() };
}
