import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMAND_ERROR_MESSAGE, DiscordClient, type Command, type GatewayFrame, type GatewaySocket } from '../src/client.js';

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

test('a throwing command still acknowledges the interaction with an ephemeral error', async () => {
  const boom: Command = {
    name: 'boom',
    description: 'Always throws.',
    run() { throw new Error('handler exploded'); },
  };
  const sockets: FakeSocket[] = [];
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const logs: string[] = [];
  const client = new DiscordClient({
    token: 'test-token-123', clientId: '123456789012345678', commands: [boom],
    connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return new Response('{}');
    }) as typeof fetch,
    now: () => 1000, uptime: () => 42.9, backoff: () => 0,
    schedule: () => () => {},
    log: (level, message) => logs.push(`${level}:${message}`),
  });

  const started = client.start();
  const socket = sockets[0]!;
  socket.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }) });
  socket.emit('message', { data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { user: { id: 'bot-user' } } }) });
  await started;

  socket.emit('message', {
    data: JSON.stringify({ op: 0, s: 2, t: 'INTERACTION_CREATE', d: { id: 'interaction-1', token: 'interaction-token', type: 2, data: { name: 'boom' } } }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fetchCalls.length, 1, 'the interaction must be acknowledged exactly once');
  const call = fetchCalls[0]!;
  assert.equal(call.url, 'https://discord.com/api/v10/interactions/interaction-1/interaction-token/callback');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    type: 4,
    data: { content: COMMAND_ERROR_MESSAGE, flags: 64 },
  });
  assert.match(logs.join(' '), /error:command threw/);
  client.stop();
});
