import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocket } from 'ws';
import { openViewer } from '../browser-simulator/viewer.mjs';
import type { TouchInput } from '../src/shared/protocol.ts';

const point = { x: 40, y: 200, width: 402, height: 874 };

function stream() {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  return Object.assign(stdout, { stdin, stdout, kill() { stdout.end(); } });
}

async function connect(viewer: { url: string }) {
  const url = new URL('live', viewer.url);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, { origin: new URL(viewer.url).origin });
  await once(socket, 'open');
  return socket;
}

function send(socket: WebSocket, type: TouchInput['type'], x = point.x) {
  socket.send(JSON.stringify({ type, ...point, x }));
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 1000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for simulator input');
    await delay(5);
  }
}

test('viewer keeps touch boundaries in order and coalesces pending moves', async () => {
  const commands: TouchInput[] = [];
  const down = Promise.withResolvers<void>();
  const viewer = await openViewer({
    stream,
    async send(message: TouchInput) {
      commands.push(message);
      if (message.type === 'touch1-down') await down.promise;
    },
  }, { name: 'Test' });
  try {
    const socket = await connect(viewer);
    send(socket, 'touch1-down');
    await until(() => commands.length === 1);
    send(socket, 'touch1-move', 45);
    send(socket, 'touch1-move', 50);
    send(socket, 'touch1-up', 55);
    const received = once(socket, 'message');
    socket.send(JSON.stringify({ type: 'unsupported' }));
    await received;
    down.resolve();
    await until(() => commands.length === 3);
    assert.deepEqual(commands.map(({ type, x }) => [type, x]), [
      ['touch1-down', 40], ['touch1-move', 50], ['touch1-up', 55],
    ]);
  } finally {
    down.resolve();
    await viewer.close();
  }
});

test('closing the viewer releases a held touch before it finishes closing', async () => {
  const commands: TouchInput[] = [];
  const up = Promise.withResolvers<void>();
  const viewer = await openViewer({
    stream,
    async send(message: TouchInput) {
      commands.push(message);
      if (message.type === 'touch1-up') await up.promise;
    },
  }, { name: 'Test' });
  try {
    const socket = await connect(viewer);
    send(socket, 'touch1-down');
    await until(() => commands.length === 1);
    let closed = false;
    const closing = viewer.close().then(() => { closed = true; });
    await until(() => commands.length === 2);
    assert.deepEqual(commands[1], { ...point, type: 'touch1-up' });
    assert.equal(closed, false);
    up.resolve();
    await closing;
  } finally {
    up.resolve();
    await viewer.close();
  }
});
