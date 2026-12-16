// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createWithEqualityFn } from "zustand/traditional";
import { decryptVaultText } from '@lib/shadowVaultDb';
import { openOrderInstant, resolveOrderInstants } from '@lib/localOrderKey';
import { openLocalFlag } from '@lib/localAtRest';
import { MessageSearchIndex, searchRowFingerprint, tokenizeSearchText } from '@lib/searchIndex';
import type { DecryptedMessageRecord } from '@lib/storage/types';
import {
  readSqliteConversationRows,
  readSqliteMessagesByIds,
} from '@lib/storage/sqliteMessages';
import type { Message } from "./conversation";
import type { MessageId } from '@nyx/shared';

export const SEARCH_CANDIDATE_LIMIT = 200;

const searchIndex = new MessageSearchIndex();
const indexedFingerprints = new Map<string, Map<string, string>>();
const plaintextCache = new Map<string, string>();

export function resetSearchIndexForTests(): void {
  searchIndex.clear();
  indexedFingerprints.clear();
  plaintextCache.clear();
}

async function syncConversationIndex(conversationId: string): Promise<DecryptedMessageRecord[]> {
  const rows = await readSqliteConversationRows(conversationId);
  const fingerprints = indexedFingerprints.get(conversationId) ?? new Map<string, string>();
  const seen = new Set<string>();

  for (const row of rows) {
    const id = String(row.id);
    seen.add(id);
    const fingerprint = searchRowFingerprint(row);
    if (fingerprints.get(id) === fingerprint) continue;

    const isViewOnce = (await openLocalFlag(row.isViewOnce)) === true;
    const isDeletedLocal = (await openLocalFlag(row.isDeletedLocal)) === true;
    if (isViewOnce || isDeletedLocal || !row.content) {
      searchIndex.remove(id);
      plaintextCache.delete(id);
      fingerprints.set(id, fingerprint);
      continue;
    }

    const plainText = await decryptVaultText(row.content);
    if (plainText) {
      searchIndex.add(id, conversationId, plainText);
      plaintextCache.set(id, plainText);
    } else {
      searchIndex.remove(id);
      plaintextCache.delete(id);
    }
    fingerprints.set(id, fingerprint);
  }

  for (const id of Array.from(fingerprints.keys())) {
    if (seen.has(id)) continue;
    searchIndex.remove(id);
    plaintextCache.delete(id);
    fingerprints.delete(id);
  }
  indexedFingerprints.set(conversationId, fingerprints);
  return rows;
}

type State = {
  searchResults: Message[];
  highlightedMessageId: MessageId | null;
  searchQuery: string;
  isSearching: boolean;
  currentSearchToken: string | null;
  
  searchMessages: (query: string, conversationId: string) => Promise<void>;
  setHighlightedMessageId: (messageId: MessageId | null) => void;
  clearSearch: () => void;
};

export const useMessageSearchStore = createWithEqualityFn<State>((set, get) => ({
  searchResults: [],
  highlightedMessageId: null,
  searchQuery: '',
  isSearching: false,
  currentSearchToken: null,

  searchMessages: async (query, conversationId) => {
    if (!query.trim()) {
      set({ searchResults: [], isSearching: false, searchQuery: query });
      return;
    }

    const normalizedQuery = query.toLowerCase();
    let token: string | null = null;

    try {
      const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
      token = sodium.to_hex(sodium.randombytes_buf(16));
      set({ searchQuery: query, isSearching: true, currentSearchToken: token });
      
      const conversationRows = await syncConversationIndex(conversationId);
      const hasTokens = tokenizeSearchText(query).length > 0;
      const candidateIds = hasTokens
        ? searchIndex.candidates(conversationId, query, SEARCH_CANDIDATE_LIMIT)
        : null;

      let rawResults: DecryptedMessageRecord[] = conversationRows;
      if (candidateIds) {
        rawResults = await readSqliteMessagesByIds(candidateIds);
      }

      const instants = await resolveOrderInstants(rawResults);
      const ordered = rawResults
        .map((row, i) => ({ row, instant: instants[i] ?? null }))
        .sort((a, b) => (a.instant ?? 0) - (b.instant ?? 0));

      const decryptedResults: Message[] = [];
      for (const { row: msg } of ordered) {
        const id = String(msg.id);
        const plainText = plaintextCache.get(id) ?? (msg.content ? await decryptVaultText(msg.content) : null);
        if (!plainText || !plainText.toLowerCase().includes(normalizedQuery)) continue;

        const instant = await openOrderInstant(msg);
        decryptedResults.push({
          ...msg,
          content: plainText,
          createdAt: new Date(instant ?? 0).toISOString(),
        } as Message);
      }
        
      if (get().currentSearchToken === token) {
        set({ searchResults: decryptedResults, isSearching: false });
      }
    } catch (error) {
      console.error("Iron Vault Search failed:", error);
      if (get().currentSearchToken === token) {
        set({ searchResults: [], isSearching: false });
      }
    }
  },

  setHighlightedMessageId: (messageId) => set({ highlightedMessageId: messageId }),
  
  clearSearch: () => set({ searchResults: [], searchQuery: '', isSearching: false, highlightedMessageId: null }),
}));
