// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  createHandlerFailureReporter,
  makeGuardedOn,
  WSS_FIXED_EVENTS,
  WSS_KEYS_SYNC_EVENTS,
  wssDownstreamRoute,
  wssInboundTable,
} from '../src/realtime/gateway.js';
import { CLIENT_CAPABILITIES, SERVER_CAPABILITIES } from '@nyx/shared';
import {
  negotiateWssCapabilities,
  parseAnnouncedCapabilities,
  recordWssCapabilities,
} from '../src/utils/transportCapability.js';
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js';
import { TransportOpCode } from '@nyx/shared';

const here = path.dirname(fileURLToPath(import.meta.url));
const handlersSource = readFileSync(
  path.join(here, '../src/network/realtimeHandlers.ts'),
  'utf8'
);
const gatewaySource = readFileSync(
  path.join(here, '../src/realtime/gateway.ts'),
  'utf8'
);

function extractHandledKeySyncEvents(source: string): string[] {
  const fnStart = source.indexOf('export async function handleKeySync');
  assert.ok(fnStart >= 0, 'handleKeySync harus ada di realtimeHandlers.ts');
  const fnSource = source.slice(fnStart, source.indexOf('\n}', fnStart) + 2);

  const cases = new Set<string>();
  const re = /case\s+'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(fnSource)) !== null) cases.add(m[1]!);
  return [...cases].sort();
}

test('WSS_KEYS_SYNC_EVENTS non-kosong dan unik', () => {
  assert.ok(WSS_KEYS_SYNC_EVENTS.length >= 16, 'minimal 16 event KEY_SYNC');
  assert.equal(new Set(WSS_KEYS_SYNC_EVENTS).size, WSS_KEYS_SYNC_EVENTS.length, 'tidak ada duplikat');
});

test('tabel inbound = jalur tetap + seluruh KEY_SYNC, tanpa duplikat', () => {
  const table = wssInboundTable();
  const events = table.map((entry) => entry.event);

  assert.deepEqual(
    events,
    [...WSS_FIXED_EVENTS, ...WSS_KEYS_SYNC_EVENTS],
    'urutan & isi registrasi harus persis jalur tetap lalu KEY_SYNC'
  );
  assert.equal(new Set(events).size, events.length, 'registrasi ganda = handler berjalan dua kali');

  const kindOf = (event: string) => table.find((entry) => entry.event === event)?.kind;
  assert.equal(kindOf('webrtc:secure_signal'), 'webrtc');
  for (const event of WSS_KEYS_SYNC_EVENTS) {
    assert.equal(kindOf(event), 'keysync', `${event} harus diteruskan ke handleKeySync`);
  }
});

test('setiap event gateway WSS punya case di handleKeySync (tidak ada event basi/typo)', () => {
  const handled = new Set(extractHandledKeySyncEvents(handlersSource));
  const missing = WSS_KEYS_SYNC_EVENTS.filter((e) => !handled.has(e));
  assert.deepEqual(missing, [], 'event diteruskan gateway tapi tak ditangani handler');
});

test('setiap case handleKeySync bisa dicapai dari WSS (tidak ada gap WT-only)', () => {
  const handled = new Set(extractHandledKeySyncEvents(handlersSource));
  const wssEvents = new Set<string>([...WSS_FIXED_EVENTS, ...WSS_KEYS_SYNC_EVENTS]);
  const gaps = handled.size > 0 ? [...handled].filter((e) => !wssEvents.has(e)) : [];

  assert.deepEqual(
    gaps,
    [],
    `case handleKeySync tanpa rute WSS (klien fallback kehilangan event ini): ${gaps.join(', ')}`
  );
});


test('routing downstream: setiap opcode dipetakan ke event yang benar', () => {
  const json = { from: 'peer', type: 'offer', payload: 'x' };

  assert.deepEqual(wssDownstreamRoute(TransportOpCode.CHAT_MESSAGE, json), {
    event: 'message:new',
    payload: json,
  });
  assert.deepEqual(wssDownstreamRoute(TransportOpCode.KICK, json), {
    event: 'force_logout',
    payload: json,
  });
  assert.deepEqual(wssDownstreamRoute(TransportOpCode.ACK, { msgId: 'm1', data: { ok: true } }), {
    event: 'message:ack_delivered',
    payload: { msgId: 'm1', data: { ok: true } },
  });

  for (const opCode of [TransportOpCode.WEBRTC_SIGNAL, TransportOpCode.WEBRTC_ICE]) {
    const route = wssDownstreamRoute(opCode, json);
    assert.equal(route.event, 'webrtc:secure_signal');
    assert.notEqual(route.event, 'message:new', 'sinyal WebRTC tidak boleh dikirim sebagai pesan chat');
    assert.equal(route.payload, json, 'envelope relay diteruskan utuh');
  }
});

test('routing downstream: KEY_SYNC memakai event dari payload dan mengirim `data` saja', () => {
  const keySync = TransportOpCode.KEY_SYNC;
  const receipt = { event: 'receipt:batch', data: { conversationId: 'c1', ciphertext: 'opaque' } };
  assert.deepEqual(wssDownstreamRoute(keySync, receipt), {
    event: 'receipt:batch',
    payload: { conversationId: 'c1', ciphertext: 'opaque' },
  });

  assert.deepEqual(wssDownstreamRoute(keySync, {}), { event: 'message:new', payload: undefined });
  assert.deepEqual(wssDownstreamRoute(keySync, { event: 42, data: 'x' }), {
    event: 'message:new',
    payload: 'x',
  });
  assert.deepEqual(wssDownstreamRoute(keySync, { event: '', data: 'x' }), {
    event: 'message:new',
    payload: 'x',
  });
});


test('guard: handler yang melempar tidak lolos sebagai unhandledRejection, koneksi diputus', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let disconnects = 0;
  const fakeSocket = {
    on(event: string, listener: (...args: unknown[]) => void) { listeners.set(event, listener); },
    disconnect() { disconnects += 1; },
  };
  const guardedOn = makeGuardedOn(
    fakeSocket as never,
    createHandlerFailureReporter(fakeSocket as never, 'u1')
  );

  const replies: unknown[] = [];
  guardedOn('webrtc:secure_signal', async () => { throw new Error('boom'); });
  const listener = listeners.get('webrtc:secure_signal');
  assert.ok(listener, 'handler harus terdaftar');
  listener({ payload: 1 }, (reply: unknown) => replies.push(reply));

  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(disconnects, 1, 'sesi bermasalah direset, proses tetap hidup');
  assert.deepEqual(replies, [{ ok: false, error: 'INTERNAL_ERROR' }], 'callback klien dijawab, tidak menggantung');
});

test('guard: handler yang berhasil tidak memutus koneksi dan tidak membalas apa pun', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let disconnects = 0;
  const guardedOn = makeGuardedOn(
    { on(event, listener) { listeners.set(event, listener); }, disconnect() { disconnects += 1; } } as never,
    () => { throw new Error('seharusnya tidak dipanggil'); }
  );

  const seen: unknown[][] = [];
  guardedOn('webrtc:secure_signal', async (...args) => { seen.push(args); });
  listeners.get('webrtc:secure_signal')!({ to: 'opaque', type: 'offer' });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(seen, [[{ to: 'opaque', type: 'offer' }]], 'argumen diteruskan apa adanya');
  assert.equal(disconnects, 0);
});


test('kapabilitas WSS: klien legacy (tanpa field) = daftar kosong, bukan error', () => {
  assert.deepEqual(parseAnnouncedCapabilities(undefined), []);
  assert.deepEqual(parseAnnouncedCapabilities(null), []);
  assert.deepEqual(parseAnnouncedCapabilities([]), []);
  assert.deepEqual(negotiateWssCapabilities(undefined), []);
});

test('kapabilitas WSS: bentuk cacat ditolak sebagai legacy (satu klien cacat tidak memutus handshake)', () => {
  for (const bad of ['spqr-ratchet', 42, { caps: ['x'] }, [1], [''], ['a'.repeat(65)], Array(33).fill('c')]) {
    assert.deepEqual(parseAnnouncedCapabilities(bad), [], `bentuk cacat lolos: ${JSON.stringify(bad)}`);
  }
});

test('kapabilitas WSS: irisan dengan SERVER_CAPABILITIES (klien tak bisa mengaktifkan yang tak ada)', () => {
  assert.deepEqual(
    parseAnnouncedCapabilities(['hello-v1', CLIENT_CAPABILITIES.SPQR_RATCHET, 'hello-v1']),
    ['hello-v1', CLIENT_CAPABILITIES.SPQR_RATCHET],
    'duplikat dibuang, urutan klien dipertahankan'
  );
  assert.deepEqual(
    negotiateWssCapabilities(['kt-lite', CLIENT_CAPABILITIES.SPQR_RATCHET]),
    [CLIENT_CAPABILITIES.SPQR_RATCHET],
    'kapabilitas tak dikenal server tidak pernah masuk hasil'
  );
  assert.deepEqual(negotiateWssCapabilities([...SERVER_CAPABILITIES]), [...SERVER_CAPABILITIES]);
  assert.deepEqual(negotiateWssCapabilities(['multi-device']), [], 'kapabilitas yang tidak ada tidak diiklankan');
});

test('kapabilitas WSS terlihat di metrik: per kapabilitas, dan "none" bila tak ada yang cocok', () => {
  resetMetricsForTests();
  recordWssCapabilities([]);
  recordWssCapabilities([CLIENT_CAPABILITIES.SPQR_RATCHET]);
  recordWssCapabilities([CLIENT_CAPABILITIES.HELLO_V1, CLIENT_CAPABILITIES.SPQR_RATCHET]);

  const text = renderMetricsText();
  const value = (capability: string): number => {
    const match = text.match(new RegExp(`nyx_wss_capability_total\\{capability="${capability}"\\} (\\d+)`));
    return match ? Number.parseInt(match[1]!, 10) : 0;
  };
  assert.equal(value('none'), 1, 'koneksi tanpa kapabilitas yang cocok tercatat sebagai none');
  assert.equal(value(CLIENT_CAPABILITIES.SPQR_RATCHET), 2, 'rollout spqr-ratchet harus terukur');
  assert.equal(value(CLIENT_CAPABILITIES.HELLO_V1), 1);
  resetMetricsForTests();
});

test('gateway hanya mengiklankan kapabilitas lewat helper bersama (tanpa daftar lokal)', () => {
  assert.doesNotMatch(gatewaySource, /'spqr-ratchet'/, 'nama kapabilitas hidup di @nyx/shared');
  assert.doesNotMatch(gatewaySource, /negotiateWssCapabilities\(\[/, 'irisan dihitung helper, bukan daftar lokal');
});

test('rate limit jalur data hidup di HANDLER, bukan di gateway (satu hitungan untuk dua transport)', () => {
  for (const bucket of ['chat_message', 'message_ack_delivered']) {
    assert.doesNotMatch(
      gatewaySource,
      new RegExp(`checkRateLimit\\(userId, '${bucket}'`),
      `bucket '${bucket}' harus dipasang di realtimeHandlers, bukan gateway`
    );
  }
  assert.match(gatewaySource, /isActiveDeviceAllowed\(userId, deviceId\)/, 'gateway tetap memeriksa perangkat aktif');
});

test('gateway meneruskan msgId ke handler (paritas ACK dengan jalur WT)', () => {
  assert.match(
    gatewaySource,
    /msgId: typeof msgId === 'string' \? msgId : ''/,
    'gateway harus meneruskan msgId (arg ke-2) ke handleKeySync'
  );
});
