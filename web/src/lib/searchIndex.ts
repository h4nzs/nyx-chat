// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const SEARCH_INDEX_MAX_MESSAGES = 20_000;

export function tokenizeSearchText(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

export function searchRowFingerprint(row: {
  content?: string | null;
  isDeletedLocal?: unknown;
  isViewOnce?: unknown;
}): string {
  const content = typeof row.content === 'string' ? row.content : '';
  const head = content.slice(0, 8);
  const tail = content.slice(-8);
  return [
    content.length,
    head,
    tail,
    typeof row.isDeletedLocal === 'boolean' ? String(row.isDeletedLocal) : String(row.isDeletedLocal ?? ''),
    typeof row.isViewOnce === 'boolean' ? String(row.isViewOnce) : String(row.isViewOnce ?? ''),
  ].join('|');
}

interface IndexedMessage {
  conversationId: string;
  tokens: string[];
}

export class MessageSearchIndex {
  private readonly maxMessages: number;

  constructor(options: { maxMessages?: number } = {}) {
    this.maxMessages = options.maxMessages ?? SEARCH_INDEX_MAX_MESSAGES;
  }

  private byToken = new Map<string, Set<string>>();
  private byId = new Map<string, IndexedMessage>();
  private sortedTokens: string[] | null = null;
  private recency: string[] = [];

  get size(): number {
    return this.byId.size;
  }

  get conversationCount(): number {
    return new Set([...this.byId.values()].map((entry) => entry.conversationId)).size;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  add(id: string, conversationId: string, text: string): void {
    if (this.byId.has(id)) {
      this.touch(conversationId);
      return;
    }
    const tokens = tokenizeSearchText(text);
    if (tokens.length === 0) return;

    this.byId.set(id, { conversationId, tokens });
    for (const token of tokens) {
      const bucket = this.byToken.get(token);
      if (bucket) bucket.add(id);
      else this.byToken.set(token, new Set([id]));
    }
    this.sortedTokens = null;
    this.touch(conversationId);
    this.evictIfNeeded();
  }

  remove(id: string): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    this.byId.delete(id);
    for (const token of entry.tokens) {
      const bucket = this.byToken.get(token);
      if (!bucket) continue;
      bucket.delete(id);
      if (bucket.size === 0) {
        this.byToken.delete(token);
        this.sortedTokens = null;
      }
    }
  }

  clear(): void {
    this.byToken.clear();
    this.byId.clear();
    this.recency = [];
    this.sortedTokens = null;
  }

  candidates(conversationId: string, query: string, limit = 200): string[] {
    const queryTokens = tokenizeSearchText(query);
    if (queryTokens.length === 0) return [];
    this.touch(conversationId);

    const perToken: Set<string>[] = [];
    for (const token of queryTokens) {
      const matched = this.matchTokenSubstring(token);
      if (matched.size === 0) return [];
      perToken.push(matched);
    }

    perToken.sort((a, b) => a.size - b.size);
    let result = perToken[0]!;
    for (let i = 1; i < perToken.length; i++) {
      const next = perToken[i]!;
      const intersection = new Set<string>();
      for (const id of result) {
        if (next.has(id)) intersection.add(id);
      }
      result = intersection;
      if (result.size === 0) return [];
    }

    const out: string[] = [];
    for (const id of this.byId.keys()) {
      if (!result.has(id)) continue;
      const entry = this.byId.get(id);
      if (!entry || entry.conversationId !== conversationId) continue;
      out.push(id);
      if (out.length >= limit) break;
    }
    return out;
  }

  idsForConversation(conversationId: string): string[] {
    const out: string[] = [];
    for (const [id, entry] of this.byId) {
      if (entry.conversationId === conversationId) out.push(id);
    }
    return out;
  }

  private matchTokenSubstring(needle: string): Set<string> {
    const result = new Set<string>();
    for (const token of this.sortedTokenList()) {
      if (!token.includes(needle)) continue;
      const bucket = this.byToken.get(token);
      if (bucket) for (const id of bucket) result.add(id);
    }
    return result;
  }

  private sortedTokenList(): string[] {
    if (!this.sortedTokens) this.sortedTokens = [...this.byToken.keys()].sort();
    return this.sortedTokens;
  }

  private touch(conversationId: string): void {
    const at = this.recency.indexOf(conversationId);
    if (at !== -1) this.recency.splice(at, 1);
    this.recency.push(conversationId);
  }

  private evictIfNeeded(): void {
    while (this.byId.size > this.maxMessages && this.recency.length > 1) {
      const oldest = this.recency[0];
      if (oldest === undefined) return;
      for (const id of this.idsForConversation(oldest)) this.remove(id);
      this.recency.shift();
    }
  }
}
