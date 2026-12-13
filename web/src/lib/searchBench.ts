// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { MessageSearchIndex } from './searchIndex';

export interface SearchFixtureOptions {
  messageCount: number;
  conversationCount?: number;
  rareTerm?: string;
}

export interface SearchFixtureMessage {
  id: string;
  conversationId: string;
  text: string;
}

const WORDS = [
  'harga', 'proyek', 'jadwal', 'besok', 'laporan', 'kantor', 'keluarga', 'jalan',
  'kirim', 'terima', 'kunci', 'rahasia', 'grup', 'panggilan', 'berkas', 'foto',
  'catatan', 'rencana', 'sekolah', 'pasar', 'makan', 'siang', 'malam', 'pagi',
];

function makeRng(seed = 0x2f6e2b1): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 0xffffffff;
  };
}

export function generateSearchFixture(opts: SearchFixtureOptions): SearchFixtureMessage[] {
  const { messageCount, conversationCount = 20, rareTerm = 'needle' } = opts;
  const rng = makeRng();
  const messages: SearchFixtureMessage[] = [];

  for (let i = 0; i < messageCount; i++) {
    const wordCount = 6 + Math.floor(rng() * 12);
    const words: string[] = [];
    for (let w = 0; w < wordCount; w++) {
      words.push(WORDS[Math.floor(rng() * WORDS.length)] ?? 'kata');
    }
    if (i % 97 === 0) words.splice(Math.floor(rng() * words.length), 0, rareTerm);
    messages.push({
      id: `msg_${i}`,
      conversationId: `conv_${i % conversationCount}`,
      text: words.join(' '),
    });
  }
  return messages;
}

export interface SearchBenchPhase {
  ms: number;
  peakHeapBytes: number;
  peakRssBytes: number;
}

export interface SearchBenchResult {
  messageCount: number;
  conversationCount: number;
  indexedTokens: number;
  build: SearchBenchPhase;
  coldSearch: SearchBenchPhase;
  warmSearch: SearchBenchPhase;
  warmSearchMsPerQuery: number;
  selectiveCandidates: number;
  commonCandidates: number;
}

export interface SearchBenchOptions extends SearchFixtureOptions {
  warmIterations?: number;
  commonQuery?: string;
  fixture?: SearchFixtureMessage[];
}

export const SEARCH_BENCH_BUDGET = {
  buildMs: 5_000,
  searchMs: 100,
  peakHeapBytes: 512 * 1024 * 1024,
} as const;

function startMemorySample(intervalMs = 10): { stop(): { peakHeapBytes: number; peakRssBytes: number } } {
  const memUsage = (globalThis as {
    process?: { memoryUsage?: () => { heapUsed: number; rss: number } };
  }).process?.memoryUsage;

  let peakHeapBytes = 0;
  let peakRssBytes = 0;
  const read = () => {
    if (!memUsage) return;
    const usage = memUsage();
    if (usage.heapUsed > peakHeapBytes) peakHeapBytes = usage.heapUsed;
    if (usage.rss > peakRssBytes) peakRssBytes = usage.rss;
  };
  read();

  let timer: ReturnType<typeof setInterval> | undefined;
  if (typeof setInterval === 'function') timer = setInterval(read, intervalMs);

  return {
    stop: () => {
      if (timer) clearInterval(timer);
      read();
      return { peakHeapBytes, peakRssBytes };
    },
  };
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function runSearchBenchmark(opts: SearchBenchOptions): SearchBenchResult {
  const {
    messageCount,
    conversationCount = 20,
    rareTerm = 'needle',
    warmIterations = 20,
    commonQuery = 'kirim',
    fixture,
  } = opts;

  const messages = fixture ?? generateSearchFixture({ messageCount, conversationCount, rareTerm });
  const index = new MessageSearchIndex();
  const primaryConversation = messages.find((m) => m.text.includes(rareTerm))?.conversationId
    ?? messages[0]?.conversationId
    ?? 'conv_0';

  const buildSample = startMemorySample();
  const buildStart = nowMs();
  for (const message of messages) index.add(message.id, message.conversationId, message.text);
  const buildMs = nowMs() - buildStart;
  const buildMemory = buildSample.stop();

  const coldSample = startMemorySample();
  const coldStart = nowMs();
  const selectiveCandidates = index.candidates(primaryConversation, rareTerm).length;
  const coldMs = nowMs() - coldStart;
  const coldMemory = coldSample.stop();

  let commonCandidates = 0;
  const warmSample = startMemorySample();
  const warmStart = nowMs();
  for (let i = 0; i < warmIterations; i++) {
    const query = i % 2 === 0 ? rareTerm : commonQuery;
    const found = index.candidates(primaryConversation, query);
    if (i % 2 === 1) commonCandidates = found.length;
  }
  const warmMs = nowMs() - warmStart;
  const warmMemory = warmSample.stop();

  return {
    messageCount: messages.length,
    conversationCount,
    indexedTokens: index.size,
    build: { ms: buildMs, ...buildMemory },
    coldSearch: { ms: coldMs, ...coldMemory },
    warmSearch: { ms: warmMs, ...warmMemory },
    warmSearchMsPerQuery: warmMs / Math.max(1, warmIterations),
    selectiveCandidates,
    commonCandidates,
  };
}

export function formatSearchBenchmark(result: SearchBenchResult): string {
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  return [
    `search-index bench — ${result.messageCount} pesan / ${result.conversationCount} percakapan`,
    `  build       : ${result.build.ms.toFixed(1)} ms (puncak heap ${mb(result.build.peakHeapBytes)} MB)`,
    `  cari (dingin): ${result.coldSearch.ms.toFixed(1)} ms — kandidat selektif ${result.selectiveCandidates}`,
    `  cari (hangat): ${result.warmSearchMsPerQuery.toFixed(2)} ms/query — kandidat umum ${result.commonCandidates}`,
    `  memori cari : puncak heap ${mb(result.warmSearch.peakHeapBytes)} MB / rss ${mb(result.warmSearch.peakRssBytes)} MB`,
  ].join('\n');
}
