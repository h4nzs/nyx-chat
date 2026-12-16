// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import '@testing-library/jest-dom';
import { Buffer } from 'buffer';

global.Buffer = Buffer;

const localStorageMock = (function() {
  let store: Record<string, string> = {};
  return {
    getItem: function(key: string) {
      return store[key] || null;
    },
    setItem: function(key: string, value: string) {
      store[key] = value.toString();
    },
    removeItem: function(key: string) {
      delete store[key];
    },
    clear: function() {
      store = {};
    }
  };
})();
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

class WorkerMock {
  url: string;
  onmessage: ((ev: MessageEvent) => void) | null;
  constructor(stringUrl: string) {
    this.url = stringUrl;
    this.onmessage = null;
  }
  postMessage(_msg: unknown) {
  }
  terminate() {}
}
global.Worker = WorkerMock as unknown as typeof global.Worker;
