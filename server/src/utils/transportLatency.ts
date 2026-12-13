// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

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
