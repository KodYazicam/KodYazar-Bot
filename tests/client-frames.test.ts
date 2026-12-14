import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DiscordClient, type GatewayFrame, type GatewaySocket } from '../src/client.js';

class FakeSocket implements GatewaySocket {
  private readonly listeners = new Map<string, Array<(event: GatewayFrame) => void>>();
  send(): void {}
  close(): void {}
  addEventListener(type: string, listener: (event: GatewayFrame) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: GatewayFrame = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const logs: string[] = [];
  const client = new DiscordClient({
    token: 'test-token-123', clientId: '123456789012345678', commands: [],
    connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return new Response('{}');
    }) as typeof fetch,
    now: () => 1000, uptime: () => 42.9, backoff: () => 0,
    schedule: () => () => {},
    log: (level, message) => logs.push(`${level}:${message}`),
  });
  return { client, sockets, fetchCalls, logs };
}

async function ready(h: ReturnType<typeof harness>): Promise<FakeSocket> {
  const started = h.client.start();
  const socket = h.sockets[0]!;
  socket.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }) });
  socket.emit('message', { data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { user: { id: 'bot-user' } } }) });
  await started;
  return socket;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('ignores non-object gateway frames instead of throwing out of the listener', async () => {
  const h = harness();
  const socket = await ready(h);
  for (const frame of ['null', '42', '"text"', 'true', '[]']) {
    assert.doesNotThrow(() => socket.emit('message', { data: frame }), `frame ${frame} must not throw`);
  }
  assert.match(h.logs.join(' '), /ignored malformed gateway frame/);
  assert.equal(h.sockets.length, 1);
  h.client.stop();
});

test('ignores INTERACTION_CREATE payloads that are not objects', async () => {
  const h = harness();
  const socket = await ready(h);
  for (const [sequence, data] of [[2, null], [3, undefined], [4, 'nope'], [5, [1, 2]]] as const) {
    socket.emit('message', { data: JSON.stringify({ op: 0, s: sequence, t: 'INTERACTION_CREATE', d: data }) });
  }
  await tick();
  assert.equal(h.fetchCalls.length, 0);
  assert.match(h.logs.join(' '), /ignored malformed interaction payload/);
  assert.equal(h.sockets.length, 1);
  h.client.stop();
});
