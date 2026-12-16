// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Measure from event receipt to handler end; rejected paths count, throws do not.

import { WSS_INGRESS_SECONDS, observeHistogram } from './metrics.js';

function nowMilliseconds(): number {
  return performance.now();
}

export async function measureWssIngress<T>(run: () => Promise<T>): Promise<T> {
  const started = nowMilliseconds();
  const result = await run();
  observeHistogram(WSS_INGRESS_SECONDS, (nowMilliseconds() - started) / 1000);
  return result;
}
