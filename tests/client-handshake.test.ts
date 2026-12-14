import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DiscordClient, HANDSHAKE_TIMEOUT_MS, type GatewayFrame, type GatewaySocket } from '../src/client.js';

class FakeSocket implements GatewaySocket {
  readonly sent: string[] = [];
  closed: { code?: number } | null = null;
  private readonly listeners = new Map<string, Array<(event: GatewayFrame) => void>>();
  send(data: string): void { this.sent.push(data); }
  close(code?: number): void { this.closed = { code }; this.emit('close', { code }); }
  addEventListener(type: string, listener: (event: GatewayFrame) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: GatewayFrame = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

interface Gate { fn: () => void; ms: number; cancelled: boolean }

function harness() {
  const sockets: FakeSocket[] = [];
  const gates: Gate[] = [];
  const logs: string[] = [];
  const client = new DiscordClient({
    token: 'test-token-123', clientId: '123456789012345678', commands: [],
    connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    now: () => 1000, uptime: () => 42.9, backoff: () => 0,
    schedule: (run, ms) => {
      const gate: Gate = { fn: run, ms, cancelled: false };
      gates.push(gate);
      return () => { gate.cancelled = true; };
    },
    log: (level, message) => logs.push(`${level}:${message}`),
  });
  return { client, sockets, gates, logs };
}

const gateOf = (h: ReturnType<typeof harness>, ms: number) =>
  h.gates.find((gate) => gate.ms === ms && !gate.cancelled);

async function ready(h: ReturnType<typeof harness>): Promise<FakeSocket> {
  const started = h.client.start();
  const socket = h.sockets[0]!;
  socket.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }) });
  socket.emit('message', { data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { user: { id: 'bot-user' } } }) });
  await started;
  return socket;
}

test('a handshake that never reaches READY times out and reconnects', () => {
  const h = harness();
  const started = h.client.start();
  // The client is retrying after the timeout, so keep the pending start quiet.
  void started.catch(() => undefined);
  const socket = h.sockets[0]!;
  const handshake = gateOf(h, HANDSHAKE_TIMEOUT_MS);
  assert.ok(handshake, 'opening a socket must schedule a handshake timeout');
  handshake.fn();
  assert.deepEqual(socket.closed, { code: 4000 });
  assert.ok(h.logs.includes('warn:gateway handshake timed out'));
  const reconnect = gateOf(h, 0);
  assert.ok(reconnect, 'a timed-out handshake must reconnect');
  reconnect.fn();
  assert.equal(h.sockets.length, 2);
  h.client.stop();
});

test('READY cancels the handshake timeout', async () => {
  const h = harness();
  await ready(h);
  assert.equal(gateOf(h, HANDSHAKE_TIMEOUT_MS), undefined);
  h.client.stop();
});

test('stop() cancels a handshake timeout that has not fired', () => {
  const h = harness();
  void h.client.start().catch(() => undefined);
  h.client.stop();
  assert.equal(h.gates.filter((gate) => !gate.cancelled).length, 0);
});

test('a reconnect after READY is bounded by the handshake timeout', async () => {
  const h = harness();
  const first = await ready(h);
  first.emit('close', { code: 1006 });
  gateOf(h, 0)?.fn();
  const second = h.sockets[1]!;
  const handshake = gateOf(h, HANDSHAKE_TIMEOUT_MS);
  assert.ok(handshake, 'a reconnect must also schedule a handshake timeout');
  handshake.fn();
  assert.deepEqual(second.closed, { code: 4000 });
  h.client.stop();
});
