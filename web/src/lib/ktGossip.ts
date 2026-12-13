// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { decryptValueAtRest, encryptValueAtRest } from './keychainDb';
import { KT_GOSSIP_PREFIX, openKtSqliteKv } from './storage/ktKv';
import type { KvStore } from './storage/types';

export const KT_GOSSIP_FIELD = 'ktG';

export const KT_GOSSIP_MAX_TREE_SIZE = 1_000_000_000;

export const KT_GOSSIP_MAX_PEERS = 64;

const HEX_32_BYTES = /^[0-9a-f]{64}$/;

export interface KtHeadAnchor {
  root: string;
  treeSize: number;
}

export type KtGossipVerdict =
  | 'no-anchor'
  | 'consistent'
  | 'peer-ahead'
  | 'peer-stale'
  | 'split-view';

export function parseHeadAnchor(value: unknown): KtHeadAnchor | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as { r?: unknown; s?: unknown; root?: unknown; treeSize?: unknown };
  const root = typeof candidate.r === 'string' ? candidate.r : candidate.root;
  const size = typeof candidate.s === 'number' ? candidate.s : candidate.treeSize;
  if (typeof root !== 'string' || !HEX_32_BYTES.test(root)) return undefined;
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size <= 0 ||
    size > KT_GOSSIP_MAX_TREE_SIZE
  ) {
    return undefined;
  }
  return { root, treeSize: size };
}

export function treeHeadField(anchor: KtHeadAnchor | null | undefined): Record<string, unknown> {
  const valid = parseHeadAnchor(anchor);
  if (!valid) return {};
  return { [KT_GOSSIP_FIELD]: { r: valid.root, s: valid.treeSize } };
}

export function extractTreeHeadField(plaintext: string): KtHeadAnchor | undefined {
  try {
    const parsed = JSON.parse(plaintext) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return undefined;
    return parseHeadAnchor(parsed[KT_GOSSIP_FIELD]);
  } catch {
    return undefined;
  }
}

export function evaluateGossipHead(
  local: KtHeadAnchor | null | undefined,
  peer: KtHeadAnchor | null | undefined
): KtGossipVerdict {
  const peerHead = parseHeadAnchor(peer);
  if (!peerHead) return 'no-anchor';
  const localHead = parseHeadAnchor(local);
  if (!localHead) return 'no-anchor';
  if (peerHead.treeSize === localHead.treeSize) {
    return peerHead.root === localHead.root ? 'consistent' : 'split-view';
  }
  return peerHead.treeSize > localHead.treeSize ? 'peer-ahead' : 'peer-stale';
}

let localAnchor: KtHeadAnchor | null = null;

export function setLocalAnchor(anchor: KtHeadAnchor | null | undefined): void {
  localAnchor = parseHeadAnchor(anchor) ?? null;
}

export function getLocalAnchor(): KtHeadAnchor | null {
  return localAnchor;
}

export function resetLocalAnchorForTests(): void {
  localAnchor = null;
}

export interface KtGossipRecord {
  peerId: string;
  head: KtHeadAnchor;
  at: number;
  verdict: KtGossipVerdict;
}

export interface KtGossipStorage {
  read(): Promise<string | undefined>;
  write(value: string): Promise<void>;
}

export interface KtGossipDeps {
  storage: KtGossipStorage;
  now?: () => number;
  maxPeers?: number;
  onSplitView?: (record: KtGossipRecord) => void;
  log?: (event: string, detail: Record<string, unknown>) => void;
}

export interface KtGossip {
  recordPeerHead(peerId: string, head: unknown): Promise<KtGossipVerdict>;
  list(): Promise<KtGossipRecord[]>;
  splitViews(): Promise<KtGossipRecord[]>;
  forget(peerId: string): Promise<void>;
  clear(): Promise<void>;
  setAnchor(anchor: KtHeadAnchor | null): Promise<void>;
  loadAnchor(): Promise<KtHeadAnchor | null>;
}

interface KtGossipBlob {
  a: KtHeadAnchor | null;
  p: KtGossipRecord[];
}

function parseRecords(value: unknown): KtGossipRecord[] {
  if (!Array.isArray(value)) return [];
  const out: KtGossipRecord[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Partial<KtGossipRecord>;
    const head = parseHeadAnchor(record.head);
    if (typeof record.peerId !== 'string' || !head) continue;
    out.push({
      peerId: record.peerId,
      head,
      at: typeof record.at === 'number' ? record.at : 0,
      verdict: (record.verdict ?? 'no-anchor') as KtGossipVerdict,
    });
  }
  return out;
}

function parseBlob(value: string | undefined): KtGossipBlob {
  if (!value) return { a: null, p: [] };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return { a: null, p: [] };
    const blob = parsed as Partial<KtGossipBlob>;
    return { a: parseHeadAnchor(blob.a) ?? null, p: parseRecords(blob.p) };
  } catch {
    return { a: null, p: [] };
  }
}

export function createKtGossip(deps: KtGossipDeps): KtGossip {
  const now = deps.now ?? (() => Date.now());
  const maxPeers = deps.maxPeers ?? KT_GOSSIP_MAX_PEERS;
  const log = deps.log ?? (() => {});

  const read = async (): Promise<KtGossipBlob> =>
    parseBlob(await deps.storage.read().catch(() => undefined));

  const write = async (blob: KtGossipBlob): Promise<void> => {
    try {
      await deps.storage.write(JSON.stringify(blob));
    } catch (error) {
      log('kt_gossip_write_failed', { message: (error as Error).message });
    }
  };

  const recordPeerHead = async (peerId: string, head: unknown): Promise<KtGossipVerdict> => {
    const parsed = parseHeadAnchor(head);
    if (!parsed) return 'no-anchor';

    const blob = await read();
    const verdict = evaluateGossipHead(getLocalAnchor() ?? blob.a, parsed);
    const previous = blob.p.find((record) => record.peerId === peerId);
    if (
      previous &&
      previous.verdict === verdict &&
      previous.head.root === parsed.root &&
      previous.head.treeSize === parsed.treeSize
    ) {
      return verdict;
    }

    const record: KtGossipRecord = { peerId, head: parsed, at: now(), verdict };
    const next = [record, ...blob.p.filter((entry) => entry.peerId !== peerId)].slice(0, maxPeers);
    await write({ a: getLocalAnchor() ?? blob.a, p: next });

    if (verdict === 'split-view') {
      log('kt_gossip_split_view', {
        peerId,
        treeSize: parsed.treeSize,
        localRoot: (getLocalAnchor() ?? blob.a)?.root,
        peerRoot: parsed.root,
      });
      deps.onSplitView?.(record);
    }
    return verdict;
  };

  return {
    recordPeerHead,
    async list() {
      return (await read()).p;
    },
    async splitViews() {
      return (await read()).p.filter((record) => record.verdict === 'split-view');
    },
    async forget(peerId: string) {
      const blob = await read();
      const next = blob.p.filter((record) => record.peerId !== peerId);
      if (next.length !== blob.p.length) await write({ a: blob.a, p: next });
    },
    async clear() {
      await write({ a: null, p: [] });
    },
    async setAnchor(anchor: KtHeadAnchor | null) {
      setLocalAnchor(anchor);
      const blob = await read();
      await write({ a: getLocalAnchor(), p: blob.p });
    },
    async loadAnchor() {
      const blob = await read();
      setLocalAnchor(blob.a);
      return getLocalAnchor();
    },
  };
}

export const KT_GOSSIP_ROW_ID = 'peers';

async function getGossipKv(): Promise<KvStore> {
  return openKtSqliteKv();
}

const storage: KtGossipStorage = {
  async read(): Promise<string | undefined> {
    try {
      const kv = await getGossipKv();
      const row = await kv.get<{ blob: string }>(`${KT_GOSSIP_PREFIX}${KT_GOSSIP_ROW_ID}`);
      if (!row?.blob) return undefined;
      return (await decryptValueAtRest(row.blob)) ?? undefined;
    } catch {
      return undefined;
    }
  },
  async write(value: string): Promise<void> {
    try {
      const blob = await encryptValueAtRest(value);
      const kv = await getGossipKv();
      await kv.put({
        key: `${KT_GOSSIP_PREFIX}${KT_GOSSIP_ROW_ID}`,
        value: { id: KT_GOSSIP_ROW_ID, blob },
      });
    } catch {
    }
  },
};

let singleton: KtGossip | null = null;

type SplitViewListener = (record: KtGossipRecord) => void;
const splitViewListeners = new Set<SplitViewListener>();

export function onKtSplitView(listener: SplitViewListener): () => void {
  splitViewListeners.add(listener);
  return () => splitViewListeners.delete(listener);
}

export function ktGossip(): KtGossip {
  if (!singleton) {
    singleton = createKtGossip({
      storage,
      log: (event, detail) => {
        try {
          console.warn(`[KT] ${event}`, detail);
        } catch {
        }
      },
      onSplitView: (record) => {
        for (const listener of splitViewListeners) {
          try {
            listener(record);
          } catch {
          }
        }
      },
    });
  }
  return singleton;
}

export async function recordPeerTreeHead(peerId: string, head: unknown): Promise<KtGossipVerdict> {
  try {
    return await ktGossip().recordPeerHead(peerId, head);
  } catch {
    return 'no-anchor';
  }
}

export async function loadStoredAnchor(): Promise<KtHeadAnchor | null> {
  try {
    return await ktGossip().loadAnchor();
  } catch {
    return null;
  }
}

export async function storeAnchor(anchor: KtHeadAnchor | null): Promise<void> {
  try {
    await ktGossip().setAnchor(anchor);
  } catch {
    setLocalAnchor(anchor);
  }
}

export async function clearKtGossip(): Promise<void> {
  setLocalAnchor(null);
  try {
    await ktGossip().clear();
  } catch {
  }
}

export function resetKtGossipForTests(): void {
  singleton = null;
  splitViewListeners.clear();
  resetLocalAnchorForTests();
}
