// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

const TEMP_ID_COUNTER_BITS = 12;
const TEMP_ID_RANDOM_BITS = 9;

const TEMP_ID_COUNTER_MASK = (1 << TEMP_ID_COUNTER_BITS) - 1;
const TEMP_ID_RANDOM_MASK = (1 << TEMP_ID_RANDOM_BITS) - 1;

let bootRandom = 0;
try {
  const buf = new Uint16Array(1);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(buf);
    bootRandom = buf[0]! & TEMP_ID_RANDOM_MASK;
  } else {
    bootRandom = Math.floor(Math.random() * (TEMP_ID_RANDOM_MASK + 1));
  }
} catch {
  bootRandom = Math.floor(Math.random() * (TEMP_ID_RANDOM_MASK + 1));
}

let counter = 0;
let counterSecond = 0;

export const generateTempId = (): number => {
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (counterSecond === nowSeconds) {
    counter = (counter + 1) & TEMP_ID_COUNTER_MASK;
  } else {
    counterSecond = nowSeconds;
    counter = Math.floor(Math.random() * TEMP_ID_COUNTER_MASK);
  }

  return (
    (nowSeconds * (1 << (TEMP_ID_COUNTER_BITS + TEMP_ID_RANDOM_BITS))) +
    (counter << TEMP_ID_RANDOM_BITS) +
    bootRandom
  );
};

export const __tempIdInternals = {
  get bootRandom() {
    return bootRandom;
  },
  MAX_SAFE_TEMP_ID: 2 ** 53 - 1,
};
