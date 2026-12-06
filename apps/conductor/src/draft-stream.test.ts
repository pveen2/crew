import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { WebSocket, type RawData } from 'ws';
import type { ServerMessage } from '@crew/protocol';
import type { Runtime } from './runtime.ts';
import { startServer } from './server.ts';

test('a client joining mid-draft receives the prefix before deltas, and legacy clients still receive full drafts', async () => {
  let publish!: (message: ServerMessage) => void;
  const server = await startServer({
    subscribe(listener: typeof publish) {
      publish = listener;
      return () => {};
    },
    canSee: () => true,
  } as unknown as Runtime, { port: 0, token: 'test-token' });
  const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws?token=test-token`;
  const live = { threadId: 'thread', sessionId: 'session' };
  const clients: WebSocket[] = [];
  function connect(suffix: string) {
    const socket = new WebSocket(base + suffix);
    clients.push(socket);
    const messages = once(socket, 'message');
    return { socket, hello: messages };
  }
  const receive = (ws: WebSocket) => once(ws, 'message').then(([data]) => JSON.parse((data as RawData).toString()));
  try {
    publish({ kind: 'draft', ...live, text: 'first' });
    const modern = connect('&deltas=1');
    // Both initial frames can arrive in the same socket read.
    const snapshot = new Promise<ServerMessage>((resolve) => modern.socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerMessage;
      if (frame.kind === 'draft') resolve(frame);
    }));
    assert.deepEqual(await snapshot, { kind: 'draft', ...live, text: 'first' });
    const legacy = connect('');
    await legacy.hello;
    const next = receive(modern.socket);
    const full = receive(legacy.socket);
    publish({ kind: 'draft', ...live, text: 'first second' });
    publish({ kind: 'draft_delta', ...live, delta: ' second' });
    assert.equal((await next).delta, ' second');
    assert.equal((await full).text, 'first second');
  } finally {
    for (const ws of clients) ws.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
